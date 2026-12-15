import type * as WorkspaceTools from './managed-workspace-tools.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const limit = 8 * 1024 * 1024;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export async function privateDirectory(path: string) {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  )
    throw Error('Unsafe runtime cache');
}
async function cached(path: string, expected: string) {
  try {
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > limit
    )
      return false;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (stat.ino !== info.ino || stat.dev !== info.dev || stat.size > limit) return false;
      return digest(await handle.readFile()) === expected;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/** Download only the fixed, same-origin artifact and verify it before caching. */
export async function loadManagedBundle(
  origin: string,
  directory: string,
  expected: string,
  fetchFile: typeof fetch = fetch,
) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || !/^[a-f0-9]{64}$/.test(expected))
    throw Error('Invalid runtime source');
  await privateDirectory(directory);
  const target = join(directory, 'runtime-' + expected + '.mjs');
  if (await cached(target, expected)) return target;
  const response = await fetchFile(new URL('/relory-runtime-bundle.mjs', url), {
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok || !response.body || response.redirected) throw Error('Runtime unavailable');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw Error('Runtime exceeds limit');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (digest(bytes) !== expected) throw Error('Runtime digest mismatch');
  const temp = target + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, target);
    const folder = await open(directory, 'r');
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  } finally {
    await unlink(temp).catch(() => undefined);
  }
  if (!(await cached(target, expected))) throw Error('Runtime cache verification failed');
  return target;
}

/** Workspace operations need the pinned parser and content scanner. */
export async function loadWorkspaceTools(origin: string, directory: string, expected: string) {
  if (basename(directory) !== digest(Buffer.from(origin)).slice(0, 24))
    throw Error('Runtime origin does not match the installed endpoint');
  const target = await loadManagedBundle(origin, directory, expected);
  return import(pathToFileURL(target).href) as Promise<typeof WorkspaceTools>;
}
