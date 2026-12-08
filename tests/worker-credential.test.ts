import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, open, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readContextCredential, readPrivateFile } from '../apps/worker/src/credential.js';
import { loadWorkerSettings } from '../apps/worker/src/config.js';

const directories: string[] = [];

async function privateDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'context-worker-secret-'));
  directories.push(directory);
  return directory;
}

async function writePrivateFile(path: string, content: string): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

function credential(projectId: string, overrides: Record<string, unknown> = {}) {
  return {
    token: `ctx_${randomBytes(32).toString('base64url')}`,
    project_id: projectId,
    scopes: ['context:read', 'context:publish'],
    source_publisher: true,
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe('worker secret file boundary', () => {
  it('reads a private file and rejects group-readable files', async () => {
    const directory = await privateDirectory();
    const path = join(directory, 'secret');
    await writePrivateFile(path, 'synthetic-secret');
    expect((await readPrivateFile(path, 64)).toString()).toBe('synthetic-secret');
    await chmod(path, 0o640);
    await expect(readPrivateFile(path, 64)).rejects.toThrow('permissions are unsafe');
  });

  it('rejects symlinked secret files and permissive parent directories', async () => {
    const directory = await privateDirectory();
    const secret = join(directory, 'secret');
    const link = join(directory, 'secret-link');
    await writePrivateFile(secret, 'synthetic-secret');
    await symlink(secret, link);
    await expect(readPrivateFile(link, 64)).rejects.toThrow('permissions are unsafe');
    await chmod(directory, 0o755);
    await expect(readPrivateFile(secret, 64)).rejects.toThrow('permissions are unsafe');
  });

  it('rejects files that exceed the configured byte bound', async () => {
    const directory = await privateDirectory();
    const path = join(directory, 'secret');
    await writePrivateFile(path, 'x'.repeat(33));
    await expect(readPrivateFile(path, 32)).rejects.toThrow('size or permissions are invalid');
  });

  it('accepts only a project-bound source publisher with exact read and publish scopes', async () => {
    const directory = await privateDirectory();
    const projectId = randomUUID();
    const path = join(directory, 'worker.json');
    await writePrivateFile(path, JSON.stringify(credential(projectId)));
    const loaded = await readContextCredential(path, projectId);
    expect(loaded.expiresAt).toBeGreaterThan(Date.now());
    expect(loaded.token).toMatch(/^ctx_[A-Za-z0-9_-]{43}$/);

    await expect(readContextCredential(path, randomUUID())).rejects.toThrow(
      'limited to this project',
    );
    await writePrivateFile(
      join(directory, 'reviewer.json'),
      JSON.stringify(credential(projectId, { scopes: ['context:read', 'context:review'] })),
    );
    await expect(
      readContextCredential(join(directory, 'reviewer.json'), projectId),
    ).rejects.toThrow('limited to this project');
    await writePrivateFile(
      join(directory, 'ordinary.json'),
      JSON.stringify(credential(projectId, { source_publisher: false })),
    );
    await expect(
      readContextCredential(join(directory, 'ordinary.json'), projectId),
    ).rejects.toThrow('limited to this project');
  });

  it('loads the production database URL from a private file and rejects environment URLs', async () => {
    const directory = await privateDirectory();
    const databaseUrlPath = join(directory, 'database-url');
    const databaseUrl = 'postgresql://worker@database.internal:5432/context';
    await writePrivateFile(databaseUrlPath, `${databaseUrl}\n`);
    const environment: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      WORKER_PROJECT_ID: randomUUID(),
      GITLAB_API_URL: 'https://gitlab.example.com',
      CONTEXT_API_URL: 'https://context.example.com',
      WORKER_CONTEXT_CREDENTIAL_FILE: join(directory, 'worker.json'),
      PROVIDER_CREDENTIAL_KEY_FILE: join(directory, 'provider-key'),
      DB_TLS: 'true',
      WORKER_DATABASE_URL_FILE: databaseUrlPath,
    };
    const loaded = await loadWorkerSettings(environment);
    expect(loaded.WORKER_DATABASE_URL).toBe(databaseUrl);

    const directEnvironmentUrl = { ...environment, WORKER_DATABASE_URL: databaseUrl };
    await expect(loadWorkerSettings(directEnvironmentUrl)).rejects.toThrow(
      'use a private URL file, and enable database TLS in production',
    );
  });

  it('requires HTTPS for worker endpoints in production, including loopback hosts', async () => {
    const directory = await privateDirectory();
    const databaseUrlPath = join(directory, 'database-url');
    await writePrivateFile(databaseUrlPath, 'postgresql://worker@database.internal:5432/context\n');
    const environment: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      WORKER_PROJECT_ID: randomUUID(),
      GITLAB_API_URL: 'https://gitlab.example.com',
      CONTEXT_API_URL: 'https://context.example.com',
      WORKER_CONTEXT_CREDENTIAL_FILE: join(directory, 'worker.json'),
      PROVIDER_CREDENTIAL_KEY_FILE: join(directory, 'provider-key'),
      DB_TLS: 'true',
      WORKER_DATABASE_URL_FILE: databaseUrlPath,
    };
    await expect(
      loadWorkerSettings({ ...environment, GITLAB_API_URL: 'http://127.0.0.1:8080' }),
    ).rejects.toThrow('loopback HTTP is development-only');
    await expect(
      loadWorkerSettings({ ...environment, CONTEXT_API_URL: 'http://localhost:3000' }),
    ).rejects.toThrow('loopback HTTP is development-only');
    await expect(
      loadWorkerSettings({ ...environment, GITLAB_API_URL: 'http://gitlab.example.com' }),
    ).rejects.toThrow('loopback HTTP is development-only');
    await expect(loadWorkerSettings({ ...environment, DB_TLS: 'false' })).rejects.toThrow(
      'enable database TLS in production',
    );
    const developmentSettings = await loadWorkerSettings({
      ...environment,
      NODE_ENV: 'development',
      DB_TLS: 'false',
      GITLAB_API_URL: 'http://127.0.0.1:8080',
      CONTEXT_API_URL: 'http://localhost:3000',
    });
    expect(developmentSettings.GITLAB_API_URL).toContain('127.0.0.1');
  });
});
