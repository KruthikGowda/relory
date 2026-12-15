import { beforeAll, afterAll, test, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { ContextService } from '../packages/application/src/index.js';
let f: Awaited<ReturnType<typeof fixture>>,
  app: Awaited<ReturnType<typeof buildApp>>,
  token: string,
  credential: string;
const host = '127.0.0.1:3101';
const logs: string[] = [];
const root = (body: object, bearer = token) =>
  app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      host,
      authorization: `Bearer ${bearer}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    payload: body,
  });
const invoke = async (name: string, args: object = {}) => {
  const r = await root({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  expect(r.statusCode).toBe(200);
  return r.json().result;
};
const value = (r: { content: { text: string }[] }) => JSON.parse(r.content[0]!.text);
beforeAll(async () => {
  f = await fixture();
  token = newToken();
  credential = randomUUID();
  await f.owner.query(
    "INSERT INTO app.organization_memberships VALUES($1,$2,'maintainer',true,false)",
    [f.org, f.subject],
  );
  await f.owner.query(
    "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at)VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour')",
    [
      credential,
      f.org,
      f.subject,
      tokenDigest(token),
      ['context:read', 'context:publish', 'context:explore', 'work:write'],
    ],
  );
  app = await buildApp({
    db: f.db,
    publicUrl: `http://${host}`,
    rateLimit: 10000,
    logger: true,
    logStream: { write: (l) => logs.push(l) },
  });
});
afterAll(async () => {
  await app?.close();
  await f?.db.close();
});
test('negotiated native tools expose truthful read/write hints and enforce the split before dispatch', async () => {
  const native = (body: object, bearer = token) =>
    app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        host,
        authorization: `Bearer ${bearer}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'x-relory-checkpoint': '4',
        'x-relory-capture': '1',
        'x-relory-tools': 'split',
      },
      payload: body,
    });
  const listed = (await native({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).json()
    .result.tools;
  expect(listed.map((t: { name: string }) => t.name)).toEqual(['context', 'context_action']);
  expect(listed.find((t: { name: string }) => t.name === 'context').annotations.readOnlyHint).toBe(
    true,
  );
  expect(
    listed.find((t: { name: string }) => t.name === 'context_action').annotations.readOnlyHint,
  ).toBe(false);
  const count = async () =>
    (await f.owner.query('SELECT count(*)::int AS n FROM app.records')).rows[0]!.n;
  const before = await count();
  const denied = (
    await native({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'context',
        arguments: {
          operation: 'propose_context',
          input: {
            project: f.project,
            kind: 'decision',
            title: 'Facade policy probe',
            content: 'This mutation must not execute.',
          },
        },
      },
    })
  ).json().result;
  expect(denied.isError).toBe(true);
  expect(value(denied).code).toBe('INVALID_INPUT');
  expect(await count()).toBe(before);
  const allowed = (
    await native({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'context',
        arguments: {
          operation: 'get_context',
          input: { project: f.project, query: 'native facade' },
        },
      },
    })
  ).json().result;
  expect(allowed.isError).not.toBe(true);
  const foreign = (
    await native({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'context',
        arguments: {
          operation: 'get_context',
          input: { project: f.foreign, query: 'native facade' },
        },
      },
    })
  ).json().result;
  expect(value(foreign).code).toBe('FORBIDDEN');
  expect(
    (await native({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }, newToken()))
      .statusCode,
  ).toBe(401);
});
test('one authenticated endpoint discovers authorized projects and denies missing/legacy credentials', async () => {
  const discovery = (await root({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).json().result;
  expect(
    discovery.tools
      .filter(
        (tool: { name: string; _meta?: Record<string, unknown> }) =>
          tool._meta?.['anthropic/alwaysLoad'] === true,
      )
      .map((tool: { name: string }) => tool.name),
  ).toEqual(['complete_task']);
  expect(
    discovery.tools
      .filter((tool: { name: string }) => tool.name !== 'complete_task')
      .every(
        (tool: { _meta?: Record<string, unknown> }) =>
          tool._meta?.['anthropic/alwaysLoad'] === undefined,
      ),
  ).toBe(true);
  const listed = value(await invoke('list_projects'));
  expect(listed.projects.map((p: { id: string }) => p.id)).toContain(f.project);
  expect(listed.projects.map((p: { id: string }) => p.id)).not.toContain(f.foreign);
  const old = await f.session();
  expect((await root({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, old.token)).statusCode).toBe(
    401,
  );
  expect(
    (await app.inject({ method: 'POST', url: '/mcp', headers: { host }, payload: 'not json' }))
      .statusCode,
  ).toBe(401);
});
test('native workspace resolution isolates concurrent projects without shared mutable selection', async () => {
  const projects = (
    await f.owner.query('SELECT id,name FROM app.projects WHERE id=ANY($1::uuid[])', [
      [f.project, f.consumer],
    ])
  ).rows;
  const started = await Promise.all(
    projects.map(async (p) => {
      const id = randomUUID();
      const r = await invoke('context_hook', {
        event: 'prompt',
        harness: 'claude',
        client_session_id: id,
        workspace: `/workspace/${p.name}`,
        prompt: 'Review the component contract',
      });
      expect(r.isError).not.toBe(true);
      const pack = JSON.parse(value(r).hookSpecificOutput.additionalContext);
      expect(pack.project_id).toBe(p.id);
      return { id, pack };
    }),
  );
  for (const s of started) {
    const result = value(await invoke('complete_task', { task_id: s.pack.task_id, proposals: [] }));
    expect(result.completed).toBe(true);
  }
  const cross = await invoke('context_hook', {
    event: 'prompt',
    harness: 'claude',
    client_session_id: started[0]!.id,
    project: String(projects[1]!.id),
    prompt: 'Review another project',
  });
  expect(value(cross).code).toBe('PROJECT_SWITCH_REQUIRES_FRESH_SESSION');
  const foreign = await invoke('get_context', { project: f.foreign, query: 'contract' });
  expect(value(foreign).code).toBe('FORBIDDEN');
});
test('new projects enroll authorized teammates while membership removal remains effective', async () => {
  const id = randomUUID();
  await f.owner.query(
    "INSERT INTO app.projects(id,organization_id,name)VALUES($1,$2,'New Organization Project')",
    [id, f.org],
  );
  expect(
    (
      await f.owner.query(
        'SELECT role FROM app.memberships WHERE project_id=$1 AND subject_id=$2',
        [id, f.subject],
      )
    ).rows[0]?.role,
  ).toBe('maintainer');
  expect((await invoke('get_context', { project: id, query: 'contract' })).isError).not.toBe(true);
  await f.owner.query('DELETE FROM app.memberships WHERE project_id=$1 AND subject_id=$2', [
    id,
    f.subject,
  ]);
  expect(value(await invoke('get_context', { project: id, query: 'contract' })).code).toBe(
    'FORBIDDEN',
  );
});
test('root revocation immediately denies children, native hooks and old project endpoint reuse', async () => {
  const service = new ContextService(f.db);
  const org = await service.authenticateOrganization(`Bearer ${token}`);
  const p = await service.organizationProject(org, { project: f.project });
  await f.owner.query(
    'UPDATE app.organization_credentials SET revoked_at=clock_timestamp() WHERE id=$1',
    [credential],
  );
  expect((await root({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).statusCode).toBe(401);
  const visible = await f.db.transaction(p, (sql) =>
    sql.query("SELECT app.live_session('context:read') AS live"),
  );
  expect(visible.rows[0]?.live).toBe(false);
  await f.owner.query('UPDATE app.organization_credentials SET revoked_at=NULL WHERE id=$1', [
    credential,
  ]);
});
test('ambiguous or missing project selection fails without raw argument/token disclosure', async () => {
  const r = await invoke('get_context', { query: 'contract' });
  expect(value(r).code).toBe('PROJECT_SELECTION_REQUIRED');
  const canary = 'PRIVATE_INVALID_ARGUMENT_CANARY';
  const invalid = await root({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_context', arguments: { query: canary, unknown: canary } },
  });
  expect(invalid.body).not.toContain(canary);
  expect(logs.join('')).not.toContain(canary);
  expect(logs.join('')).not.toContain(token);
});

test('expiry, disabled membership and reduced parent scopes take effect for cached principals', async () => {
  const service = new ContextService(f.db);
  const org = await service.authenticateOrganization(`Bearer ${token}`);
  const principal = await service.organizationProject(org, { project: f.project });
  const live = async (scope: string) =>
    (
      await f.db.transaction(principal, (sql) =>
        sql.query('SELECT app.live_session($1) AS live', [scope]),
      )
    ).rows[0]?.live;
  await f.owner.query(
    "UPDATE app.organization_credentials SET scopes=ARRAY['context:read'] WHERE id=$1",
    [credential],
  );
  expect(await live('context:publish')).toBe(false);
  expect(await live('context:read')).toBe(true);
  await f.owner.query(
    'UPDATE app.organization_memberships SET disabled=true WHERE organization_id=$1 AND subject_id=$2',
    [f.org, f.subject],
  );
  expect(await live('context:read')).toBe(false);
  expect((await root({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).statusCode).toBe(401);
  await f.owner.query(
    'UPDATE app.organization_memberships SET disabled=false WHERE organization_id=$1 AND subject_id=$2',
    [f.org, f.subject],
  );
  await f.owner.query(
    "UPDATE app.organization_credentials SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [credential],
  );
  expect(await live('context:read')).toBe(false);
  await f.owner.query(
    "UPDATE app.organization_credentials SET expires_at=clock_timestamp()+interval '1 hour',scopes=ARRAY['context:read','context:publish','context:explore','work:write'] WHERE id=$1",
    [credential],
  );
});
test('a single named credential groups claimed Claude and Codex clients without creating another credential', async () => {
  for (const family of ['claude', 'codex']) {
    const r = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        host,
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'x-relory-harness': family,
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(r.statusCode).toBe(200);
  }
  const families = (
    await f.owner.query(
      'SELECT DISTINCT client_family FROM app.organization_activity_events WHERE credential_id=$1',
      [credential],
    )
  ).rows.map((r) => r.client_family);
  expect(families).toContain('claude');
  expect(families).toContain('codex');
  expect(
    (
      await f.owner.query(
        'SELECT count(*)::int AS n FROM app.organization_credentials WHERE id=$1',
        [credential],
      )
    ).rows[0]?.n,
  ).toBe(1);
});

test('typed Stop resolves only its own host and records the claimed harness without raw content', async () => {
  const session = randomUUID();
  const pack = JSON.parse(
    value(
      await invoke('context_hook', {
        event: 'prompt',
        harness: 'codex',
        client_session_id: session,
        project: f.project,
        prompt: 'Review component contract',
      }),
    ).hookSpecificOutput.additionalContext,
  );
  const done = await app.inject({
    method: 'POST',
    url: '/v1/context_hook',
    headers: { host, authorization: `Bearer ${token}`, 'x-relory-harness': 'codex' },
    payload: { event: 'stop', harness: 'codex', client_session_id: session },
  });
  expect(done.statusCode).toBe(200);
  expect(
    (
      await f.owner.query(
        "SELECT count(*)::int AS n FROM app.organization_activity_events WHERE credential_id=$1 AND operation='rest.context_hook' AND client_family='codex' AND outcome='ok'",
        [credential],
      )
    ).rows[0]?.n,
  ).toBe(1);
  expect(done.body).not.toContain(token);
  await invoke('complete_task', { task_id: pack.task_id, proposals: [] });
});

test('connection alone supplies bounded proactive workflow guidance with a hook-free completion path', async () => {
  const r = await root({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'connection-only-test', version: '1' },
    },
  });
  expect(r.statusCode).toBe(200);
  const instructions = r.json().result.instructions as string;
  expect(instructions.length).toBeLessThan(4096);
  expect(instructions).toContain('without a user activation prompt');
  expect(instructions).toContain('Without task_id');
  const resource = await root({
    jsonrpc: '2.0',
    id: 2,
    method: 'resources/read',
    params: { uri: 'context://workflow' },
  });
  const guide = JSON.parse(resource.json().result.contents[0].text);
  expect(guide.connection_only).toContain('does not register lifecycle hooks');
  expect(guide.lifecycle.complete).toContain('manage_work');
});

test('organization MCP serves the Obsidian inventory and snapshot-bound read', async () => {
  const proposal = value(
    await invoke('propose_context', {
      project: f.project,
      idempotency_key: randomUUID(),
      kind: 'observation',
      title: 'Managed note fixture',
      content: 'The cache uses the project revision.',
      paths: [],
    }),
  );
  const inventory = value(await invoke('context_inventory', { project: f.project }));
  expect(inventory).toMatchObject({
    status: 'ok',
    organization_id: f.org,
    records: expect.arrayContaining([
      expect.objectContaining({ id: proposal.id, project_id: f.project }),
    ]),
  });
  const read = value(
    await invoke('read_context', {
      project: f.project,
      id: proposal.id,
      inventory_snapshot: inventory.snapshot,
    }),
  );
  expect(read).toMatchObject({
    status: 'ok',
    id: proposal.id,
    content: 'The cache uses the project revision.',
  });
  const idWithOpaqueSnapshot = {
    id: proposal.id,
    project: f.project,
    inventory_snapshot: { ...inventory.snapshot, epoch: '63621112091969de3b43ed8fd5c56bf0' },
  };
  const staleRead = value(await invoke('read_context', idWithOpaqueSnapshot));
  expect(staleRead).toMatchObject({ status: 'error', code: 'INVENTORY_STALE' });
  const stalePage = value(
    await invoke('context_inventory', {
      project: f.project,
      after: proposal.id,
      snapshot: idWithOpaqueSnapshot.inventory_snapshot,
    }),
  );
  expect(stalePage).toMatchObject({ status: 'error', code: 'INVENTORY_STALE' });
  const wrongProject = await invoke('read_context', {
    project: f.unrelated,
    id: proposal.id,
    inventory_snapshot: inventory.snapshot,
  });
  expect(wrongProject.isError).toBe(true);
});
