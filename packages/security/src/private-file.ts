import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export async function assertPrivateDirectory(
  path: string,
  errorMessage = 'Private directory permissions are unsafe',
): Promise<void> {
  const directory = await lstat(path);
  if (directory.isSymbolicLink() || !directory.isDirectory() || (directory.mode & 0o077) !== 0)
    throw new Error(errorMessage);
}

export async function readPrivateFile(path: string, maxBytes: number): Promise<Buffer> {
  const target = resolve(path);
  const folder = dirname(target);
  await assertPrivateDirectory(folder, 'Private file permissions are unsafe');
  const file = await lstat(target);
  if (file.isSymbolicLink() || !file.isFile() || (file.mode & 0o077) !== 0)
    throw new Error('Private file permissions are unsafe');
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size < 1 || info.size > maxBytes)
      throw new Error('Private file size or permissions are invalid');
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes || (await handle.stat()).size > maxBytes)
      throw new Error('Private file is oversized');
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
