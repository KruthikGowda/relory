import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalHash, readPrivateFile } from '../packages/security/src/index.js';
import type { CaptureHost } from './capture-provenance.js';
import type { NativeConnection } from './private-checkpoint.js';

/** Schedule only when an operator has installed the private opt-in file.
 * Credentials travel through the child's stdin, never its arguments or environment. */
export async function scheduleFieldEvidence(
  connection: NativeConnection,
  host: CaptureHost,
  rootHash: string,
  projectId: string,
  options: { config?: string; worker?: string[] } = {},
) {
  const config = options.config ?? join(homedir(), '.relory', 'field-evidence.json');
  try {
    const info = await lstat(config);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077
    )
      return false;
    // Avoid starting the large checker in unrelated workspaces. The worker
    // repeats these checks and validates the full configuration before sending.
    const settings = JSON.parse((await readPrivateFile(config, 16384)).toString('utf8')) as {
      enabled?: unknown;
      root?: unknown;
      endpoint?: unknown;
      project?: unknown;
    };
    if (
      settings.enabled !== true ||
      typeof settings.root !== 'string' ||
      settings.endpoint !== connection.url ||
      settings.project !== projectId ||
      resolve(settings.root) !== settings.root ||
      (await realpath(settings.root)) !== (await realpath(host.cwd)) ||
      canonicalHash({ root: await realpath(host.cwd) }) !== rootHash
    )
      return false;
    const command = options.worker ?? [
      process.execPath,
      fileURLToPath(new URL('./field-evidence-worker.mjs', import.meta.url)),
    ];
    const child = spawn(command[0]!, command.slice(1), {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      // Avoid passing unrelated credentials or Git overrides to the worker.
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => ['PATH', 'HOME', 'LANG'].includes(key)),
      ),
    });
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ connection, host, rootHash, projectId, config }));
    child.unref();
    return true;
  } catch {
    return false;
  }
}
