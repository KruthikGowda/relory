import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { assertPrivateDirectory, readPrivateFile } from '../packages/security/src/private-file.js';
import { normalizeManagedRepository } from './workspace-remote.js';

type Options = {
  /** Only detached workers can wait for a human response. */
  waitForDecision?: boolean;
  directory?: string;
  /** Synthetic test adapter. Production uses the local macOS dialog. */
  prompt?: (repository: string) => Promise<boolean | undefined>;
};
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** The credential is used only as a local identity fingerprint and is never stored. */
export function workspaceConsentIdentity(endpoint: string, token: string) {
  return digest(JSON.stringify(['relory-workspace-consent-v1', endpoint, token]));
}
function location(repository: string, identity: string, options: Options) {
  if (
    !identity ||
    identity.length > 1024 ||
    normalizeManagedRepository('https://' + repository) !== repository
  )
    throw Error('Invalid consent scope');
  const directory = options.directory ?? join(homedir(), '.relory', 'workspace-consent');
  const key = digest(JSON.stringify(['v1', identity, repository]));
  return {
    directory,
    key,
    decision: join(directory, key + '.json'),
    pending: join(directory, key + '.pending'),
  };
}
async function privateDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(directory);
  if ((await lstat(directory)).uid !== process.getuid?.()) throw Error('Invalid consent owner');
}
async function decisionAt(path: string, key: string): Promise<boolean | undefined> {
  try {
    if ((await lstat(path)).uid !== process.getuid?.()) return;
    const value = JSON.parse((await readPrivateFile(path, 1024)).toString('utf8'));
    if (value.version === 1 && value.key === key && ['yes', 'no'].includes(value.decision))
      return value.decision === 'yes';
  } catch {
    /* Missing or unsafe decisions never grant consent. */
  }
}

// This fixed worker survives the host hook's short deadline. No repository content,
// local workspace path, credential or shell command is interpolated into its code.
const worker =
  `
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const dialog = ` +
  JSON.stringify(`on run argv
  set repository to item 1 of argv
  set messageText to "Allow Relory to add or join " & repository & "?" & return & return & "Relory will automatically share screened project memories, changed export names, type contracts and relative file paths. Git credentials stay on this Mac. Operators can read eligible project memory. Authorized teammates can read and contribute within their permissions. Project-linked deliveries can give recipients temporary read access immediately. Operator review can happen later. You can decline and keep using handoffs."
  set answer to display dialog messageText with title "Relory workspace consent" buttons {"No", "Yes"} default button "No" giving up after 120
  if gave up of answer then return "timeout"
  return button returned of answer
end run`) +
  `;
async function main() {
  let raw = '';
  for await (const chunk of process.stdin) { raw += chunk; if (raw.length > 4096) return; }
  const { directory, key, repository, nonce } = JSON.parse(raw);
  if (!/^[a-f0-9]{64}$/.test(key) || !/^[a-f0-9-]{36}$/.test(nonce)) return;
  const pending = join(directory, key + '.pending'), decision = join(directory, key + '.json');
  const valid = async () => {
    const dir = await fs.lstat(directory), lock = await fs.lstat(pending);
    return dir.isDirectory() && !dir.isSymbolicLink() && dir.uid === process.getuid() && !(dir.mode & 0o077)
      && lock.isFile() && !lock.isSymbolicLink() && lock.uid === process.getuid()
      && !(lock.mode & 0o077) && (await fs.readFile(pending, 'utf8')) === nonce;
  };
  try {
    if (!(await valid())) return;
    const answer = (await exec('/usr/bin/osascript', ['-e', dialog, '--', repository],
      { timeout: 130000, maxBuffer: 1024 })).stdout.trim();
    if (!['Yes', 'No'].includes(answer) || !(await valid())) return;
    const file = await fs.open(decision, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify({ version: 1, key, decision: answer.toLowerCase() })); await file.sync(); }
    finally { await file.close(); }
  } catch {} finally {
    try { if (await valid()) await fs.unlink(pending); } catch {}
  }
}
main().catch(() => {});
`;

/** Inspect only the decision for this Mac, credential and remote. */
export async function workspaceChoice(
  repository: string,
  identity: string,
  options: Pick<Options, 'directory'> = {},
) {
  const p = location(repository, identity, options);
  await privateDirectory(p.directory);
  return decisionAt(p.decision, p.key);
}

/** Ask once per credential identity and repository. A missing answer fails closed.
 * The macOS dialog runs independently so an existing inbox remains responsive.
 */
export async function workspaceConsent(
  repository: string,
  identity: string,
  options: Options = {},
): Promise<boolean> {
  try {
    const p = location(repository, identity, options);
    await privateDirectory(p.directory);
    const previous = await decisionAt(p.decision, p.key);
    if (previous !== undefined) return previous;
    if (options.prompt) {
      const answer = await options.prompt(repository);
      if (answer === undefined) return false;
      const file = await open(p.decision, 'wx', 0o600).catch(() => undefined);
      if (!file) return (await decisionAt(p.decision, p.key)) === true;
      try {
        await file.writeFile(
          JSON.stringify({ version: 1, key: p.key, decision: answer ? 'yes' : 'no' }),
        );
        await file.sync();
      } finally {
        await file.close();
      }
      return answer;
    }
    if (process.platform !== 'darwin') return false;
    const nonce = randomUUID();
    let lock = await open(p.pending, 'wx', 0o600).catch(() => undefined);
    if (!lock) {
      const decided = await decisionAt(p.decision, p.key);
      if (decided !== undefined) return decided;
      // A crashed worker may leave a lock. Expire it only after its dialog deadline.
      const info = await lstat(p.pending).catch(() => undefined);
      if (
        info?.isFile() &&
        !info.isSymbolicLink() &&
        info.uid === process.getuid?.() &&
        (info.mode & 0o077) === 0 &&
        Date.now() - info.mtimeMs > 180000
      )
        await unlink(p.pending).catch(() => undefined);
      // A stale lock should not force the developer to wait for another hook;
      // race-safe creation below either wins the prompt or fails closed.
      lock = await open(p.pending, 'wx', 0o600).catch(() => undefined);
      if (!lock) return (await decisionAt(p.decision, p.key)) === true;
    }
    try {
      await lock.writeFile(nonce);
      await lock.sync();
    } finally {
      await lock.close();
    }
    const child = spawn(process.execPath, ['-e', worker], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('error', () => {
      void unlink(p.pending).catch(() => undefined);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ directory: p.directory, key: p.key, repository, nonce }));
    if (options.waitForDecision) {
      // The dialog writes a private, identity-bound decision before exiting.
      // Do not interpret a clean exit, dismissal or timeout as consent.
      await new Promise<void>((done) => child.once('close', () => done()));
      return (await decisionAt(p.decision, p.key)) === true;
    }
    child.unref();
    return false;
  } catch {
    return false;
  }
}

/** Clear a local choice so the next hook asks again. No remote state is changed. */
export async function resetWorkspaceConsent(
  repository: string,
  identity: string,
  options: Options = {},
) {
  const p = location(repository, identity, options);
  await privateDirectory(p.directory);
  for (const path of [p.decision, p.pending]) {
    const info = await lstat(path).catch(() => undefined);
    if (
      info?.isFile() &&
      !info.isSymbolicLink() &&
      info.uid === process.getuid?.() &&
      (info.mode & 0o077) === 0
    )
      await unlink(path).catch(() => undefined);
  }
}
