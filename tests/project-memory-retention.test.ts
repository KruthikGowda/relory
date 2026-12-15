import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from './helpers.js';

const permanent = '9999-12-31T00:00:00.000Z';
const iso = (date: unknown) => new Date(String(date)).toISOString();
const kinds = [
  'observation',
  'decision',
  'convention',
  'api_contract',
  'component_contract',
  'database_change',
];

async function setup() {
  const f = await fixture();
  const owner = f.owner;
  const set = async (enabled: boolean) =>
    (
      await owner.query('SELECT app.set_project_memory_retention($1,$2) AS changed', [
        f.org,
        enabled,
      ])
    ).rows[0]?.changed;
  const read = async (id: string) =>
    (
      await owner.query(
        'SELECT expires_at,ordinary_expires_at,current_version,state,restricted,audience FROM app.records WHERE id=$1',
        [id],
      )
    ).rows[0]!;
  const add = async (
    kind: string,
    options: {
      state?: string;
      expired?: boolean;
      invalid?: boolean;
      foreign?: boolean;
      project?: string;
    } = {},
  ) => {
    const id = randomUUID();
    const params = [
      options.foreign ? f.otherOrg : f.org,
      options.foreign ? f.foreign : (options.project ?? f.project),
      id,
      options.foreign ? f.otherSubject : f.subject,
      options.state ?? 'proposed',
    ];
    await owner.query(
      `INSERT INTO app.records(organization_id,project_id,id,created_by,state,kind,current_version,audience,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,1,'project',clock_timestamp()+$7::integer*interval '1 day')`,
      [...params, kind, options.expired ? -1 : 2],
    );
    await owner.query(
      `INSERT INTO app.record_versions(organization_id,project_id,record_id,created_by,state,version,title,content,paths,valid_from,valid_until)
      VALUES($1,$2,$3,$4,$5,1,'Synthetic retention fixture','Synthetic project notes','{}',now()-interval '2 days',CASE WHEN $6 THEN now()-interval '1 day' END)`,
      [...params, !!options.invalid],
    );
    return id;
  };
  return { f, owner, set, read, add };
}

test('retention is an owner-only, scoped, reversible opt-in and never revives removed records', async () => {
  const { f, owner, set, read, add } = await setup();
  try {
    expect((await f.db.query('SELECT app.health_ready_095() AS ready')).rows[0]?.ready).toBe(true);
    for (const role of ['context_app', 'context_control', 'context_worker']) {
      const acl = (
        await owner.query(
          `SELECT has_function_privilege($1,'app.set_project_memory_retention(uuid,boolean)','execute') AS change,
         has_table_privilege($1,'app.project_memory_retention','insert') AS insert`,
          [role],
        )
      ).rows[0];
      expect(acl).toEqual({ change: false, insert: false });
    }
    await expect(
      f.db.query('SELECT app.set_project_memory_retention($1,true)', [f.org]),
    ).rejects.toThrow();
    const active = await Promise.all(
      kinds.map((kind, i) => add(kind, { state: i % 2 ? 'accepted' : 'proposed' })),
    );
    const blocked = await add('decision');
    await owner.query(
      "INSERT INTO app.deletion_ledger(organization_id,project_id,record_id,reason) VALUES($1,$2,$3,'expired')",
      [f.org, f.project, blocked],
    );
    const excluded = [
      blocked,
      await add('handoff'),
      await add('observation', { expired: true }),
      await add('observation', { invalid: true }),
      await add('decision', { state: 'revoked' }),
      await add('convention', { state: 'superseded' }),
      await add('decision', { foreign: true }),
    ];
    const originals = await Promise.all([...active, ...excluded].map(read));
    expect(await set(true)).toBe(active.length);
    expect(await set(true)).toBe(0);
    for (const [i, id] of active.entries()) {
      const row = await read(id);
      expect(iso(row.expires_at)).toBe(permanent);
      expect(row.ordinary_expires_at).toEqual(originals[i]?.expires_at);
      expect(row.current_version).toBe(1);
    }
    expect(await Promise.all(excluded.map(read))).toEqual(originals.slice(active.length));
    const future = randomUUID();
    await owner.query(
      "INSERT INTO app.projects(id,organization_id,name) VALUES($1,$2,'Future project')",
      [future, f.org],
    );
    expect(iso((await read(await add('observation', { project: future }))).expires_at)).toBe(
      permanent,
    );
    for (const id of [await add('handoff'), await add('observation', { foreign: true })]) {
      expect((await read(id)).ordinary_expires_at).toBeNull();
    }
    expect(await set(false)).toBe(active.length + 1);
    expect(await set(false)).toBe(0);
    expect(await Promise.all([...active, ...excluded].map(read))).toEqual(originals);
    expect((await read(await add('observation'))).ordinary_expires_at).toBeNull();
  } finally {
    await f.db.close();
  }
});

test('service edits preserve the latest ordinary expiry, validity, authorization and feed boundaries', async () => {
  const { f, owner, set, read } = await setup();
  const app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3000', rateLimit: 1000 });
  try {
    const writer = await f.session(f.project, [
      'context:read',
      'context:publish',
      'context:review',
      'context:read_restricted',
    ]);
    const reader = await f.session(f.project, ['context:read']);
    const consumer = await f.session(f.consumer, ['context:read']);
    const unrelated = await f.session(f.unrelated, ['context:read']);
    const call = (s: typeof writer, op: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: '/v1/projects/' + s.projectId + '/' + op,
        headers: { host: '127.0.0.1:3000', authorization: 'Bearer ' + s.token },
        payload,
      });
    const until = new Date(Date.now() + 3600000).toISOString();
    const base = {
      kind: 'observation',
      idempotency_key: randomUUID(),
      title: 'Synthetic observation',
      content: 'A synthetic record about the adapter.',
      paths: [],
      restricted: true,
      valid_until: until,
      expires_in_seconds: 600,
    };
    const created = await call(writer, 'propose_context', base);
    expect(created.statusCode).toBe(200);
    const id = created.json().id;
    const sessions = [writer, consumer, unrelated];
    const cursors = await Promise.all(
      sessions.map(async (s) => (await call(s, 'get_changes', {})).json().cursor),
    );
    expect(await set(true)).toBe(1);
    for (const [i, s] of sessions.entries()) {
      const res = await call(s, 'get_changes', { cursor: cursors[i] });
      expect(res.json().resync_required).toBe(s !== unrelated);
    }
    const view = (await call(writer, 'read_context', { id })).json();
    expect(view.expires_at).toBe(permanent);
    expect(view.valid_until).toBe(until);
    const current = async () =>
      (await call(writer, 'search_context', { query: 'adapter' })).json().results;
    expect(await current()).toHaveLength(1);
    expect((await call(reader, 'read_context', { id })).statusCode).toBe(404);
    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(404);
    const update = {
      ...base,
      record_id: id,
      expected_version: 1,
      idempotency_key: randomUUID(),
      expires_in_seconds: 7200,
    };
    const edited = await call(writer, 'propose_context', update);
    expect(edited.statusCode).toBe(200);
    const saved = await read(id);
    expect(iso(saved.expires_at)).toBe(permanent);
    expect(Date.parse(String(saved.ordinary_expires_at))).toBeGreaterThan(Date.now() + 6500000);
    expect((await call(writer, 'propose_context', update)).json()).toEqual(edited.json());
    expect(
      (await call(writer, 'review_context', { id, expected_version: 2, state: 'accepted' }))
        .statusCode,
    ).toBe(200);
    expect((await read(id)).ordinary_expires_at).toEqual(saved.ordinary_expires_at);
    await owner.query(
      "UPDATE app.record_versions SET valid_from=now()-interval '1 hour',valid_until=now()-interval '2 minutes' WHERE record_id=$1",
      [id],
    );
    expect(await current()).toEqual([]);
    const before = (await call(consumer, 'get_changes', {})).json().cursor;
    expect(await set(false)).toBe(1);
    expect((await read(id)).expires_at).toEqual(saved.ordinary_expires_at);
    expect((await call(consumer, 'get_changes', { cursor: before })).json().resync_required).toBe(
      true,
    );
  } finally {
    await app.close();
    await f.db.close();
  }
});

test('revocation and supersession release retention and ordinary purge still scrubs expired content', async () => {
  const { f, owner, set, read, add } = await setup();
  try {
    await set(true);
    const kept = await add('observation');
    for (const state of ['revoked', 'superseded']) {
      const id = await add('decision', { state: 'accepted' });
      const backup = (await read(id)).ordinary_expires_at;
      await owner.query('UPDATE app.records SET state=$2 WHERE id=$1', [id, state]);
      const row = await read(id);
      expect(row.expires_at).toEqual(backup);
      expect(row.ordinary_expires_at).toBeNull();
      await owner.query("UPDATE app.records SET expires_at=now()-interval '1 minute' WHERE id=$1", [
        id,
      ]);
    }
    await owner.query(
      'INSERT INTO app.worker_project_bindings(login_role,organization_id,project_id) VALUES(session_user,$1,$2)',
      [f.org, f.project],
    );
    await owner.query('BEGIN');
    try {
      await owner.query('SET LOCAL ROLE context_worker');
      const res = await owner.query('SELECT app.purge_expired_context($1,100) AS count', [
        f.project,
      ]);
      expect(res.rows[0]?.count).toBe(2);
      await owner.query('COMMIT');
    } catch (e) {
      await owner.query('ROLLBACK');
      throw e;
    }
    expect(iso((await read(kept)).expires_at)).toBe(permanent);
    expect(await set(false)).toBe(1);
  } finally {
    await f.db.close();
  }
});
