import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import {
  memoryApproval,
  memorySyncReceiptSchema,
  type MemorySyncEntry,
} from '../scripts/project-memory-sync.js';
import { fixture } from './helpers.js';

test('daily sync refreshes temporary records, skips retained copies and holds changed sources', async () => {
  const listener = createServer();
  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
  const address = listener.address();
  await new Promise<void>((done) => listener.close(() => done()));
  if (!address || typeof address === 'string') throw Error();
  const origin = 'http://127.0.0.1:' + address.port;
  const f = await fixture();
  const api = await buildApp({ db: f.db, publicUrl: origin, rateLimit: 1000 });
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'relory-reviewed-sync-')));
  const sync = join(cwd, '.local/memory-sync');
  const admin = join(cwd, '.local/admin');
  const json = (path: string, data: unknown) =>
    writeFile(path, JSON.stringify(data), { mode: 0o600 });
  try {
    await api.listen({ host: '127.0.0.1', port: address.port });
    const token = newToken();
    await f.owner.query(
      "INSERT INTO app.organization_memberships(organization_id,subject_id,role) VALUES($1,$2,'contributor')",
      [f.org, f.subject],
    );
    await f.owner.query(
      "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,ARRAY['context:read','context:publish'],now()+interval '1 hour')",
      [randomUUID(), f.org, f.subject, tokenDigest(token)],
    );
    await mkdir(admin, { recursive: true, mode: 0o700 });
    await mkdir(sync, { recursive: true, mode: 0o700 });
    await json(join(admin, 'snapshot.json'), { organization_id: f.org });
    const endpoint = origin + '/mcp';
    const credential_file = join(sync, 'connection.json');
    await json(credential_file, { token, mcp_url: endpoint });
    const entry: MemorySyncEntry = {
      id: 'synthetic',
      project_id: f.project,
      harness: 'Codex',
      title: 'Fixture refresh',
      source: join(cwd, 'example.md'),
      summary:
        'Check the current fixture release and its validation job before depending on the synthetic example.',
    };
    const approve = async (source: string) => {
      await writeFile(entry.source, source);
      await json(join(sync, 'config.json'), {
        organization_id: f.org,
        endpoint,
        credential_file,
        entries: [{ ...entry, approval_sha256: memoryApproval(entry, source) }],
      });
    };
    const run = async () =>
      JSON.parse(
        (
          await promisify(execFile)(
            process.execPath,
            ['--import', import.meta.resolve('tsx'), resolve('scripts/sync-project-memory.ts')],
            { cwd },
          )
        ).stdout,
      );
    const receipt = join(sync, 'receipts/synthetic.json');
    const read = async () =>
      memorySyncReceiptSchema.parse(JSON.parse(await readFile(receipt, 'utf8')));
    const age = async () =>
      json(receipt, {
        ...(await read()),
        synced_at: new Date(Date.now() - 22 * 86400000).toISOString(),
      });
    await approve('Initial example');
    expect(await run()).toEqual({ synced: 1 });
    await age();
    expect(await run()).toEqual({ synced: 1 });
    const refreshed = await read();
    expect(refreshed.version).toBe(2);
    await f.owner.query('SELECT app.set_project_memory_retention($1,true)', [f.org]);
    await age();
    expect(await run()).toEqual({ unchanged: 1 });
    await writeFile(entry.source, 'Revised example');
    expect(await run()).toEqual({ needs_review: 1 });
    await approve('Revised example');
    expect(await run()).toEqual({ unchanged: 1 });
    expect((await read()).approval_sha256).toBe(memoryApproval(entry, 'Revised example'));
    expect(
      (
        await f.owner.query('SELECT current_version FROM app.records WHERE id=$1', [
          refreshed.record_id,
        ])
      ).rows[0]?.current_version,
    ).toBe(2);
  } finally {
    await api.close();
    await f.db.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);
