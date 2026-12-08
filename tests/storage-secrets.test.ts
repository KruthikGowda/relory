import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { connectDatabase } from '../packages/storage/src/index.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function privateDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'context-storage-secrets-'));
  await chmod(directory, 0o700);
  directories.push(directory);
  return directory;
}

describe('database CA file boundary', () => {
  it('rejects permissive and symlinked CA files before opening a database connection', async () => {
    const directory = await privateDirectory();
    const caFile = join(directory, 'database-ca.pem');
    const link = join(directory, 'database-ca-link.pem');
    await writeFile(caFile, 'synthetic CA certificate', { mode: 0o644 });
    await expect(
      connectDatabase('postgresql://user:pass@127.0.0.1:1/context', true, caFile),
    ).rejects.toThrow('permissions are unsafe');

    await chmod(caFile, 0o600);
    await symlink(caFile, link);
    await expect(
      connectDatabase('postgresql://user:pass@127.0.0.1:1/context', true, link),
    ).rejects.toThrow('permissions are unsafe');
  });
});
