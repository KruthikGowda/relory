import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadRuntimeConfig } from '../apps/api/src/config.js';

const directories: string[] = [];
async function privateDirectory() {
  const path = await mkdtemp(join(tmpdir(), 'context-api-config-'));
  await chmod(path, 0o700);
  directories.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('API runtime secret files', () => {
  it('validates Cognito scope prefixes and requires an OIDC issuer', async () => {
    const base = {
      NODE_ENV: 'development',
      PUBLIC_URL: 'http://127.0.0.1:3000',
      DATABASE_URL: 'postgresql://context_app@127.0.0.1:5432/context',
      OIDC_ISSUER: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example',
    };
    const config = await loadRuntimeConfig({
      ...base,
      OIDC_SCOPE_PREFIX: 'https://context.example/oauth',
    });
    expect(config.OIDC_SCOPE_PREFIX).toBe('https://context.example/oauth');

    await expect(
      loadRuntimeConfig({ ...base, OIDC_SCOPE_PREFIX: 'https://context.example/oauth/' }),
    ).rejects.toThrow();
    const { OIDC_ISSUER: _issuer, ...withoutIssuer } = base;
    await expect(
      loadRuntimeConfig({ ...withoutIssuer, OIDC_SCOPE_PREFIX: 'context-platform' }),
    ).rejects.toThrow();
  });

  it('loads production database and source encryption secrets from private files', async () => {
    const directory = await privateDirectory();
    const database = join(directory, 'database-url');
    const key = join(directory, 'source-key');
    const rateLimitKey = join(directory, 'rate-limit-hmac-key');
    await writeFile(database, 'postgresql://context@db/context\n', { mode: 0o600 });
    await writeFile(key, Buffer.alloc(32, 7).toString('base64'), { mode: 0o600 });
    await writeFile(rateLimitKey, Buffer.alloc(32, 8).toString('base64'), { mode: 0o600 });

    const config = await loadRuntimeConfig({
      NODE_ENV: 'production',
      PUBLIC_URL: 'https://context.example',
      DATABASE_URL_FILE: database,
      SOURCE_SECRET_ENCRYPTION_KEY_FILE: key,
      RATE_LIMIT_HMAC_KEY_FILE: rateLimitKey,
      DB_TLS: 'true',
      TRUSTED_PROXY_ADDRESSES: '10.0.0.10',
    });

    expect(config.DATABASE_URL).toBe('postgresql://context@db/context');
    expect(config.sourceSecretEncryptionKey).toEqual(Buffer.alloc(32, 7));
    expect(config.rateLimitHmacKey).toEqual(Buffer.alloc(32, 8));
  });

  it('rejects noncanonical rate-limit HMAC keys', async () => {
    const directory = await privateDirectory();
    const keyFile = join(directory, 'rate-limit-hmac-key');
    await writeFile(keyFile, Buffer.alloc(31, 8).toString('base64'), { mode: 0o600 });
    await expect(
      loadRuntimeConfig({
        NODE_ENV: 'development',
        PUBLIC_URL: 'http://127.0.0.1:3000',
        DATABASE_URL: 'postgresql://context_app@127.0.0.1:5432/context',
        RATE_LIMIT_HMAC_KEY_FILE: keyFile,
      }),
    ).rejects.toThrow('Rate-limit HMAC key must be canonical base64 for 32 bytes');
  });

  it('allows a production beta without source integration keys', async () => {
    const directory = await privateDirectory();
    const database = join(directory, 'database-url');
    const rateLimitKey = join(directory, 'rate-limit-hmac-key');
    await writeFile(database, 'postgresql://context@db/context', { mode: 0o600 });
    await writeFile(rateLimitKey, Buffer.alloc(32, 8).toString('base64'), { mode: 0o600 });

    await expect(
      loadRuntimeConfig({
        NODE_ENV: 'production',
        PUBLIC_URL: 'https://context.example',
        DATABASE_URL_FILE: database,
        DB_TLS: 'true',
      }),
    ).rejects.toThrow();

    const config = await loadRuntimeConfig({
      NODE_ENV: 'production',
      PUBLIC_URL: 'https://context.example',
      DATABASE_URL_FILE: database,
      DB_TLS: 'true',
      RATE_LIMIT_HMAC_KEY_FILE: rateLimitKey,
      TRUSTED_PROXY_ADDRESSES: '10.0.0.10,10.0.0.11',
    });

    expect(config.sourceSecretEncryptionKey).toBeUndefined();
    expect(config.trustedProxyAddresses).toEqual(['10.0.0.10', '10.0.0.11']);
    expect(config.rateLimitHmacKey).toEqual(Buffer.alloc(32, 8));
  });

  it('requires HTTPS allowlisted browser origins in production', async () => {
    const directory = await privateDirectory();
    const database = join(directory, 'database-url');
    const rateLimitKey = join(directory, 'rate-limit-hmac-key');
    await writeFile(database, 'postgresql://context@db/context', { mode: 0o600 });
    await writeFile(rateLimitKey, Buffer.alloc(32, 8).toString('base64'), { mode: 0o600 });
    const base = {
      NODE_ENV: 'production',
      PUBLIC_URL: 'https://context.example',
      DATABASE_URL_FILE: database,
      DB_TLS: 'true',
      RATE_LIMIT_HMAC_KEY_FILE: rateLimitKey,
      TRUSTED_PROXY_ADDRESSES: '10.0.0.10',
    };

    const config = await loadRuntimeConfig({ ...base, ALLOWED_ORIGINS: 'https://app.example' });
    expect(config.allowedOrigins).toEqual(['https://app.example']);
    await expect(
      loadRuntimeConfig({ ...base, ALLOWED_ORIGINS: 'http://app.example' }),
    ).rejects.toThrow('HTTPS in production');
    await expect(
      loadRuntimeConfig({ ...base, ALLOWED_ORIGINS: 'ftp://app.example' }),
    ).rejects.toThrow('HTTP(S) origins');
  });

  it('rejects direct production database credentials and conflicting sources', async () => {
    const directory = await privateDirectory();
    const database = join(directory, 'database-url');
    await writeFile(database, 'postgresql://context@db/context', { mode: 0o600 });
    const base = {
      NODE_ENV: 'production',
      PUBLIC_URL: 'https://context.example',
      DB_TLS: 'true',
    };
    await expect(
      loadRuntimeConfig({ ...base, DATABASE_URL: 'postgresql://context@db/context' }),
    ).rejects.toThrow();
    await expect(
      loadRuntimeConfig({
        ...base,
        DATABASE_URL_FILE: database,
        SOURCE_SECRET_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      }),
    ).rejects.toThrow();
    await expect(
      loadRuntimeConfig({
        ...base,
        DATABASE_URL: 'postgresql://context@db/context',
        DATABASE_URL_FILE: database,
      }),
    ).rejects.toThrow();
    await expect(
      loadRuntimeConfig({
        ...base,
        DATABASE_URL_FILE: database,
        SOURCE_SECRET_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
        SOURCE_SECRET_ENCRYPTION_KEY_FILE: database,
      }),
    ).rejects.toThrow();
  });

  it('rejects secrets in a broadly readable directory or file', async () => {
    const directory = await privateDirectory();
    const database = join(directory, 'database-url');
    await writeFile(database, 'postgresql://context@db/context', { mode: 0o600 });
    await chmod(directory, 0o755);
    await expect(
      loadRuntimeConfig({
        NODE_ENV: 'development',
        PUBLIC_URL: 'http://127.0.0.1:3000',
        DATABASE_URL_FILE: database,
      }),
    ).rejects.toThrow('Private file permissions are unsafe');
  });
});
