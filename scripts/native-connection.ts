import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export type NativeConnection = { url: string; token: string };
const service = 'com.relory.native.v1';
export function validateNativeConnection(
  value: unknown,
  approved: readonly string[],
): NativeConnection {
  if (!value || typeof value !== 'object') throw Error('Configuration unavailable');
  const { url, token } = value as Record<string, unknown>;
  if (
    typeof url !== 'string' ||
    !approved.includes(url) ||
    typeof token !== 'string' ||
    !/^ctx_[A-Za-z0-9_-]{43}$/.test(token)
  )
    throw Error('Configuration unavailable');
  const parsed = new URL(url);
  if (
    parsed.protocol !== 'https:' ||
    parsed.pathname !== '/mcp' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    throw Error('Configuration unavailable');
  return { url, token };
}
export async function approvedNativeEndpoints(): Promise<string[]> {
  const value: unknown = JSON.parse(
    await readFile(new URL('./approved-endpoints.json', import.meta.url), 'utf8'),
  );
  if (!Array.isArray(value) || value.length !== 1 || value.some((x) => typeof x !== 'string'))
    throw Error('Configuration unavailable');
  return value;
}
type Command = (args: string[], input?: string) => Promise<string>;
export const keychainCommand = (
  args: string[],
  input?: string,
  maxOutput = 8192,
  timeoutMs = 5000,
): Promise<string> =>
  new Promise((accept, reject) => {
    if (process.platform !== 'darwin') return reject(Error('This pilot requires macOS Keychain'));
    const child = spawn('/usr/bin/security', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '',
      size = 0;
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxOutput) child.kill('SIGKILL');
      else output += chunk.toString();
    });
    // Never forward Keychain diagnostics or command echoes: batch stdin contains a secret.
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.once('error', () => {
      clearTimeout(timer);
      reject(Error('Secure storage unavailable'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || size > maxOutput) reject(Error('Secure storage unavailable'));
      else accept(output);
    });
    child.stdin.end(input ?? '');
  });
function account(url: string) {
  return createHash('sha256').update(url).digest('hex');
}
export async function loadNativeConnection(
  approved: readonly string[],
  command: Command = keychainCommand,
  keychainService = service,
) {
  if (approved.length !== 1) throw Error('Configuration unavailable');
  const url = approved[0]!;
  const token = (
    await command(['find-generic-password', '-s', keychainService, '-a', account(url), '-w'])
  ).trim();
  return validateNativeConnection({ url, token }, approved);
}
export async function storeNativeConnection(
  value: unknown,
  approved: readonly string[],
  command: Command = keychainCommand,
  keychainService = service,
) {
  const connection = validateNativeConnection(value, approved);
  // Token grammar and the fixed service/hash contain no shell or security-command metacharacters.
  // security's interactive input keeps the credential out of argv, env and files.
  await command(
    ['-i'],
    `add-generic-password -U -s ${keychainService} -a ${account(connection.url)} -w ${connection.token}\n`,
  );
  // security -i can exit successfully after an individual command fails. Verify the exact item.
  const saved = await loadNativeConnection(approved, command, keychainService);
  if (saved.token !== connection.token) throw Error('Secure storage unavailable');
}
export async function nativeHeaders(harness: 'codex' | 'pi') {
  const c = await loadNativeConnection(await approvedNativeEndpoints());
  return {
    Authorization: `Bearer ${c.token}`,
    'X-Relory-Harness': harness,
    'X-Relory-Checkpoint': '4',
    'X-Relory-Capture': '1',
    'X-Relory-Tools': 'split',
  };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
  process.argv[2] === 'headers'
) {
  void nativeHeaders('codex')
    .then((h) => process.stdout.write(JSON.stringify(h)))
    .catch(() => {
      process.stderr.write('Relory secure configuration unavailable; run plugin setup.\n');
      process.exitCode = 1;
    });
}
