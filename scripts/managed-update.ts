import { createHash, randomBytes } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { assertPrivateDirectory } from '../packages/security/src/private-file.js';

export function hash(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}
async function download(origin: string, path: string, limit: number) {
  const response = await fetch(origin + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.body) throw Error('Relory is unavailable.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw Error('Unexpected Relory download.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export async function replace(
  target: string,
  content: string | Buffer,
  beforeRename?: () => Promise<void>,
) {
  const temporary = target + '.' + randomBytes(8).toString('hex');
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
    await beforeRename?.();
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}
export async function refreshRuntime(root: string, origin: string, fetchFile = download) {
  if (new URL(origin).origin !== origin || !origin.startsWith('https://'))
    throw Error('Invalid Relory origin.');
  const manifest = JSON.parse((await fetchFile(origin, '/relory-runtime.json', 2048)).toString());
  if (!/^[a-f0-9]{64}$/.test(manifest.sha256)) throw Error('Invalid Relory update.');
  const runtime = join(root, 'runtime.mjs');
  const current = await readFile(runtime).catch(() => undefined);
  if (current && hash(current) === manifest.sha256) return;
  const incoming = await fetchFile(origin, '/relory-runtime.mjs', 8 * 1024 * 1024);
  if (hash(incoming) !== manifest.sha256) throw Error('Relory update did not match its digest.');
  await replace(runtime, incoming, async () => {
    const latest = await readFile(runtime).catch(() => undefined);
    if (current ? latest?.equals(current) : !latest) return;
    throw Error('Relory changed during update.');
  });
}

/** A detached prompt worker can catch missed launchd runs. Only touch the
 * existing, origin-bound managed installation. Send no repository metadata. */
export async function checkManagedUpdate(entry: string, origin: string, refresh = refreshRuntime) {
  const root = dirname(entry);
  if (
    !/^runtime-[a-f0-9]{64}\.mjs$/.test(basename(entry)) ||
    root !== join(homedir(), '.relory', 'managed', hash(Buffer.from(origin)).slice(0, 24))
  )
    return;
  await assertPrivateDirectory(root);
  if ((await lstat(root)).uid !== process.getuid?.()) return;
  const loader = await lstat(join(root, 'runtime.mjs'));
  if (!loader.isFile() || loader.uid !== process.getuid?.() || (loader.mode & 0o077) !== 0) return;
  const marker = join(root, '.last-update-check');
  const last = await lstat(marker).catch(() => undefined);
  const age = last ? Date.now() - last.mtimeMs : Infinity;
  // Filesystem timestamps can be a fraction of a millisecond ahead of
  // Date.now(). Tolerate small clock skew, but recover after a clock reset.
  if (age >= -1000 && age < 3_600_000) return;
  await refresh(root, origin);
  await replace(marker, '');
}
