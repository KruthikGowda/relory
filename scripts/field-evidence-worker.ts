import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  canonicalHash,
  readPrivateFile,
  assertPrivateDirectory,
} from '../packages/security/src/index.js';
import { uuid } from '../packages/domain/src/index.js';
import { captureProvenanceHeld } from './capture-provenance.js';
import { extractFieldEvidence } from './local-field-evidence.js';
import {
  fieldEvidenceProposal,
  publishFieldProposalForConnection,
} from './publish-field-evidence.js';

const exec = promisify(execFile);
const configSchema = z.strictObject({
  enabled: z.literal(true),
  root: z.string().min(1),
  project: uuid,
  endpoint: z.url(),
  field: z.strictObject({ file: z.string(), owner: z.string(), name: z.string() }),
  hook: z.strictObject({ file: z.string(), name: z.string() }),
  prefixes: z.array(z.string()).optional(),
  modulePaths: z.record(z.string(), z.string()).optional(),
});
const jobSchema = z.strictObject({
  connection: z.strictObject({
    url: z.string(),
    token: z.string().regex(/^ctx_[A-Za-z0-9_-]{43}$/),
  }),
  host: z.strictObject({
    harness: z.enum(['claude', 'codex', 'pi']),
    session: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
    cwd: z.string(),
  }),
  projectId: uuid,
  rootHash: z.string().regex(/^[0-9a-f]{64}$/),
  config: z.string(),
});

/** This worker never loads working-tree code. A receipt only suppresses the same
 * project, endpoint, selectors and immutable commit after confirmed publication. */
export async function runFieldEvidenceJob(raw: unknown) {
  const job = jobSchema.parse(raw);
  const configPath = resolve(job.config);
  const stateRoot = dirname(configPath);
  const [file, parent] = await Promise.all([lstat(configPath), lstat(dirname(configPath))]);
  if (file.uid !== process.getuid?.() || parent.uid !== process.getuid?.()) throw Error();
  const config = configSchema.parse(
    JSON.parse((await readPrivateFile(configPath, 16384)).toString('utf8')),
  );
  const root = await realpath(config.root);
  const canonicalConfig = await realpath(configPath);
  if (canonicalConfig === root || canonicalConfig.startsWith(root + '/')) throw Error();
  if (
    resolve(config.root) !== root ||
    (await realpath(job.host.cwd)) !== root ||
    canonicalHash({ root }) !== job.rootHash ||
    config.endpoint !== job.connection.url ||
    config.project !== job.projectId ||
    new URL(config.endpoint).pathname !== '/mcp' ||
    (await captureProvenanceHeld(job.host, stateRoot))
  )
    throw Error();
  const state = join(stateRoot, 'field-evidence-state');
  await assertPrivateDirectory(stateRoot);
  await mkdir(state, { mode: 0o700 }).catch((e) => {
    if (e.code !== 'EEXIST') throw e;
  });
  await assertPrivateDirectory(state);
  if ((await lstat(state)).uid !== process.getuid?.()) throw Error();
  // Resolve HEAD before analysis using the same bounded analyzer. A claim per
  // selector prevents overlapping Stop events from running concurrent parsers.
  const selector = canonicalHash({ ...config, root });
  const lock = join(state, selector + '.lock');
  let handle;
  try {
    handle = await open(lock, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    // A killed worker may leave a lock. Reclaim only a private, old lock
    // whose owner process is demonstrably gone.
    const info = await lstat(lock);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      Date.now() - info.mtimeMs < 120_000
    )
      return 'busy';
    const previous = JSON.parse((await readPrivateFile(lock, 1024)).toString('utf8')) as {
      pid?: number;
    };
    if (!Number.isSafeInteger(previous.pid) || Number(previous.pid) <= 1) return 'busy';
    try {
      process.kill(Number(previous.pid), 0);
      return 'busy';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return 'busy';
    }
    const current = await lstat(lock);
    if (current.ino !== info.ino || current.dev !== info.dev) return 'busy';
    await unlink(lock);
    try {
      handle = await open(lock, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'busy';
      throw error;
    }
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
    await handle.close();
    const { project } = config;
    const request = {
      root,
      field: config.field,
      hook: config.hook,
      ...(config.prefixes ? { prefixes: config.prefixes } : {}),
      ...(config.modulePaths ? { modulePaths: config.modulePaths } : {}),
    };
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
    );
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_LAZY_FETCH: '1',
      GIT_TERMINAL_PROMPT: '0',
    });
    const head = async () =>
      (
        await exec(
          'git',
          [
            '--no-optional-locks',
            '--no-replace-objects',
            '-c',
            'core.fsmonitor=false',
            '-c',
            'core.hooksPath=/dev/null',
            'rev-parse',
            '--verify',
            'HEAD^{commit}',
          ],
          { cwd: root, env, timeout: 5000, maxBuffer: 1024 },
        )
      ).stdout.trim();
    const commit = await head();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw Error();
    const receiptPath = join(state, selector + '.receipt');
    const digest = createHash('sha256').update(JSON.stringify({ selector, commit })).digest('hex');
    try {
      const previous = JSON.parse((await readPrivateFile(receiptPath, 1024)).toString('utf8'));
      if (previous.digest === digest) return 'unchanged';
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const evidence = await extractFieldEvidence({ ...request, root, revision: commit });
    // Recheck opt-in, scope, commit and the hold before sending.
    const currentConfig = configSchema.parse(
      JSON.parse((await readPrivateFile(configPath, 16384)).toString('utf8')),
    );
    if (
      canonicalHash(currentConfig) !== canonicalHash(config) ||
      (await head()) !== commit ||
      (await realpath(job.host.cwd)) !== root ||
      (await captureProvenanceHeld(job.host, stateRoot))
    )
      throw Error();
    const proposal = await fieldEvidenceProposal(
      { ...request, root, revision: evidence.commit },
      evidence,
      project,
    );
    const receipt = await publishFieldProposalForConnection(job.connection, project, proposal);
    const temp = receiptPath + '.' + randomUUID() + '.tmp';
    const out = await open(temp, 'wx', 0o600);
    try {
      await out.writeFile(JSON.stringify({ digest, id: receipt.id, version: receipt.version }));
      await out.sync();
    } finally {
      await out.close();
    }
    await rename(temp, receiptPath);
    return 'published';
  } finally {
    await handle.close().catch(() => {});
    await unlink(lock).catch(() => {});
  }
}

// The parent passes a bounded job over stdin. Kill the process if parsing or
// network work stalls, independently of the native hook lifetime.
if (
  process.argv[1] &&
  /field-evidence-worker\.(?:mjs|ts)$/.test(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  void (async () => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 32768) throw Error();
      chunks.push(Buffer.from(chunk));
    }
    const input = Buffer.concat(chunks);
    if (process.argv[2] === '--analysis') {
      await runFieldEvidenceJob(JSON.parse(input.toString('utf8')));
      return;
    }
    // Supervise in a separate process so a synchronous checker cannot
    // prevent the wall-clock limit from firing.
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--analysis'], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 110_000);
    child.on('error', () => {
      clearTimeout(timer);
      process.exitCode = 1;
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) process.exitCode = 1;
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  })().catch(() => {
    process.exitCode = 1;
  });
}
