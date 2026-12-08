import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPrivateDirectory } from '../packages/security/src/index.js';

const directories: string[] = [];

async function privateDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'context-private-output-'));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe('private output directories', () => {
  it('accepts a real private directory', async () => {
    const directory = await privateDirectory();
    await expect(assertPrivateDirectory(directory)).resolves.toBeUndefined();
  });

  it('rejects a symlinked directory and group/world access', async () => {
    const parent = await privateDirectory();
    const target = join(parent, 'target');
    const link = join(parent, 'link');
    await mkdir(target, 0o700);
    await symlink(target, link);
    await expect(assertPrivateDirectory(link)).rejects.toThrow('permissions are unsafe');

    await chmod(target, 0o750);
    await expect(assertPrivateDirectory(target)).rejects.toThrow('permissions are unsafe');
  });

  it('rejects a regular file used as a directory', async () => {
    const directory = await privateDirectory();
    const file = join(directory, 'not-a-directory');
    await writeFile(file, 'synthetic');
    await expect(assertPrivateDirectory(file)).rejects.toThrow('permissions are unsafe');
  });
});
