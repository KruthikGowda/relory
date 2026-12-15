import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, realpath, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { fixture } from './helpers.js';
import { runFieldEvidenceJob } from '../scripts/field-evidence-worker.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest, canonicalHash } from '../packages/security/src/index.js';

const exec = promisify(execFile);
async function portNumber() {
  const server = createServer();
  await new Promise<void>((res, rej) => server.once('error', rej).listen(0, '127.0.0.1', res));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  await new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())));
  return address.port;
}
async function invoke(file: string, args: string[], input: unknown) {
  return new Promise<number | null>((res, rej) => {
    const child = spawn(process.execPath, [file, ...args], {
      env: process.env,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('error', rej);
    child.on('exit', res);
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}
async function hookResult(file: string, args: string[], input: unknown) {
  return new Promise<string>((res, rej) => {
    const child = spawn(process.execPath, [file, ...args], {
      env: process.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout.on('data', (data) => {
      output += data.toString();
    });
    child.on('error', rej);
    child.on('exit', () => res(output));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}
async function waitReceipt(state: string) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const files = await readdir(state).catch(() => []);
    const receipt = files.find((name) => name.endsWith('.receipt'));
    if (receipt)
      return JSON.parse(await readFile(join(state, receipt), 'utf8')) as {
        id: string;
        digest: string;
      };
    await new Promise((res) => setTimeout(res, 100));
  }
  throw Error('Synthetic field receipt was not confirmed');
}

test('installed native Stop schedules bounded project-only evidence and deduplicates confirmed commits', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'relory-field-auto-')));
  const f = await fixture();
  const port = await portNumber();
  const endpoint = 'http://127.0.0.1:' + port + '/mcp';
  const app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:' + port, rateLimit: 10000 });
  const privateDir = join(homedir(), '.relory');
  const git = (cwd: string, ...args: string[]) =>
    exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd });
  const credential = join(privateDir, 'field-test-' + randomUUID() + '.json');
  try {
    await mkdir(privateDir, { recursive: true, mode: 0o700 });
    const name = String(
      (await f.owner.query('SELECT name FROM app.projects WHERE id=$1', [f.project])).rows[0]!.name,
    );
    const root = join(temp, name);
    await mkdir(root);
    await git(root, 'init', '-q');
    await writeFile(join(root, 'model.ts'), 'export interface Item { key: string }\n');
    await writeFile(join(root, 'query.ts'), 'export function useQuery() {}\n');
    await writeFile(
      join(root, 'view.ts'),
      "import type { Item } from './model.js';\nimport { useQuery } from './query.js';\nexport function read(item: Item) { useQuery(); return item.key }\n",
    );
    await git(root, 'add', '.');
    await git(
      root,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'fixture',
    );
    const token = newToken();
    await f.owner.query(
      "INSERT INTO app.organization_memberships VALUES($1,$2,'maintainer',true,false)",
      [f.org, f.subject],
    );
    await f.owner.query(
      "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour')",
      [
        randomUUID(),
        f.org,
        f.subject,
        tokenDigest(token),
        ['context:read', 'context:publish', 'context:explore', 'work:write'],
      ],
    );
    const config = join(privateDir, 'field-evidence.json');
    await writeFile(
      credential,
      JSON.stringify({
        token,
        mcp_url: endpoint,
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      }),
      { mode: 0o600 },
    );
    const settings = {
      enabled: true,
      root,
      project: f.project,
      endpoint,
      field: { file: 'model.ts', owner: 'Item', name: 'key' },
      hook: { file: 'query.ts', name: 'useQuery' },
    };
    await writeFile(config, JSON.stringify(settings), { mode: 0o600 });
    await app.listen({ host: '127.0.0.1', port });
    const hook = resolve('examples/hooks/native-memory.mjs');
    const session = randomUUID();
    const common = { session_id: session, cwd: root };
    const promptOutput = await hookResult(hook, ['codex', credential], {
      ...common,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'Review the local field interface.',
    });
    expect(JSON.parse(promptOutput)).not.toHaveProperty('systemMessage');
    expect(JSON.parse(promptOutput)).toHaveProperty('hookSpecificOutput');
    const stopOutput = await hookResult(hook, ['codex', credential], {
      ...common,
      hook_event_name: 'Stop',
      last_assistant_message: '',
    });
    expect(JSON.parse(stopOutput)).toEqual({});
    const state = join(privateDir, 'field-evidence-state');
    const receipt = await waitReceipt(state);
    const record = (
      await f.owner.query(
        'SELECT r.audience,r.state,v.content FROM app.records r JOIN app.record_versions v ON v.record_id=r.id WHERE r.id=$1',
        [receipt.id],
      )
    ).rows[0]!;
    expect(record).toMatchObject({ audience: 'project', state: 'proposed' });
    expect(record.content).toContain('view.ts:3');
    expect(record.content).not.toContain('return item.key');
    expect(
      await invoke(hook, ['codex', credential], {
        ...common,
        hook_event_name: 'Stop',
        last_assistant_message: '',
      }),
    ).toBe(0);
    // The worker may still be starting. A direct invocation waits for the same lock or returns unchanged.
    const worker = resolve('examples/hooks/field-evidence-worker.mjs');
    const job = {
      connection: { url: endpoint, token },
      host: { harness: 'codex', session, cwd: root },
      rootHash: canonicalHash({ root }),
      projectId: f.project,
      config,
    };
    expect(await runFieldEvidenceJob(job)).toBe('unchanged');
    expect(await invoke(worker, ['--analysis'], job)).toBe(0);
    expect(
      (
        await f.owner.query(
          "SELECT count(*)::int n FROM app.record_versions WHERE title='Field references for Item.key'",
        )
      ).rows[0]!.n,
    ).toBe(1);
    // A different workspace, destination or disabled opt-in cannot publish.
    expect(await invoke(worker, ['--analysis'], { ...job, rootHash: '0'.repeat(64) })).toBe(1);
    expect(
      await invoke(worker, ['--analysis'], {
        ...job,
        connection: { ...job.connection, url: endpoint + '?other' },
      }),
    ).toBe(1);
    await writeFile(config, JSON.stringify({ ...settings, enabled: false }));
    expect(await invoke(worker, ['--analysis'], job)).toBe(1);
    // The same credential can access both projects. A configuration pointing
    // at the other project cannot override the authenticated task binding.
    await writeFile(config, JSON.stringify({ ...settings, project: f.consumer }));
    expect(await invoke(worker, ['--analysis'], job)).toBe(1);
    await writeFile(config, JSON.stringify(settings));
    expect(
      await invoke(worker, ['--analysis'], {
        ...job,
        host: { ...job.host, session: randomUUID() },
      }),
    ).toBe(1);
  } finally {
    await rm(join(privateDir, 'field-evidence.json'), { force: true });
    await rm(credential, { force: true });
    await app.close();
    await f.db.close();
    await rm(temp, { recursive: true, force: true });
  }
}, 40000);
