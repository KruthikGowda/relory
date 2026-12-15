import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';

let f: Awaited<ReturnType<typeof fixture>>;
let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => {
  f = await fixture();
  app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3101', rateLimit: 10000 });
});
afterAll(async () => {
  await app?.close();
  await f?.db.close();
});

async function teammate(org: string, name: string) {
  const id = randomUUID(),
    credential = randomUUID(),
    token = newToken();
  await f.owner.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [id, org]);
  await f.owner.query(
    "INSERT INTO app.organization_memberships(organization_id,subject_id,role) VALUES($1,$2,'contributor')",
    [org, id],
  );
  await f.owner.query(
    'INSERT INTO app.operator_subject_profiles(organization_id,subject_id,display_name) VALUES($1,$2,$3)',
    [org, id, name],
  );
  await f.owner.query(
    "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,ARRAY['context:read','work:write'],clock_timestamp()+interval '1 hour')",
    [credential, org, id, tokenDigest(token)],
  );
  return { id, credential, token };
}
async function resolve(credential: string, name: string) {
  return (
    await f.db.query('SELECT app.resolve_workstream_handoff($1,$2,$3,NULL,NULL,NULL) AS result', [
      credential,
      name,
      'staging',
    ])
  ).rows[0]?.result;
}

const mcp = async (token: string, method: string, params: object = {}) => {
  const response = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      host: '127.0.0.1:3101',
      authorization: 'Bearer ' + token,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    payload: { jsonrpc: '2.0', id: 1, method, params },
  });
  expect(response.statusCode).toBe(200);
  return response.json().result;
};
const call = async (token: string, name: string, args: object) => {
  const result = await mcp(token, 'tools/call', { name, arguments: args });
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0].text);
};

test('MCP discovers and delivers default coordination before any route exists', async () => {
  const a = await teammate(f.org, 'Fixture One'),
    b = await teammate(f.org, 'Fixture Two');
  const tools = (await mcp(a.token, 'tools/list')).tools;
  expect(tools.map((t: { name: string }) => t.name)).toContain('send_to_teammate');
  const directory = await call(a.token, 'handoff_inbox', { view: 'templates' });
  expect(directory.templates).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        recipient: 'Fixture Two',
        destination_project: 'Organization coordination',
      }),
    ]),
  );
  const general = await call(a.token, 'send_to_teammate', {
    recipient: 'Fixture Two',
    delivery: 'message',
    request_id: randomUUID(),
    note: 'Can we sync after lunch?',
  });
  expect(general.stage).toBe('requested');
  expect((await call(b.token, 'list_projects', {})).projects).toEqual([]);
  expect((await call(b.token, 'handoff_inbox', { view: 'inbox' })).handoffs).toContainEqual(
    expect.objectContaining({ id: general.id, coordination_note: 'Can we sync after lunch?' }),
  );
  const sent = await call(a.token, 'send_to_teammate', {
    recipient: 'Fixture Two',
    delivery: 'status',
    request_id: randomUUID(),
    update: { environment: 'staging', topic: 'configuration', state: 'needs_input' },
  });
  expect(sent.stage).toBe('requested');
  const routine = await call(a.token, 'send_to_teammate', {
    recipient: 'Fixture Two',
    delivery: 'coordination',
    request_id: randomUUID(),
    topics: ['routing'],
  });
  expect(routine.stage).toBe('requested');
  const inbox = await call(b.token, 'handoff_inbox', { view: 'inbox' });
  expect(inbox.handoffs).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: sent.id, direction: 'received' })]),
  );
});

test('approved teammates coordinate without project membership or source access', async () => {
  const a = await teammate(f.org, 'Fixture Alpha'),
    b = await teammate(f.org, 'Fixture Beta');
  const match = (await resolve(a.credential, 'Fixture Beta')) as { template_id: string };
  expect(match.template_id).toMatch(/^[0-9a-f-]{36}$/);
  const route = (
    await f.owner.query('SELECT * FROM app.direct_handoff_routes WHERE id=$1', [match.template_id])
  ).rows[0];
  expect(route).toMatchObject({
    default_coordination: true,
    source_project_id: null,
    destination_project_id: null,
  });
  const update = { environment: 'staging', topic: 'configuration', state: 'needs_input' };
  const sent = (
    await f.db.query(
      "SELECT app.send_workstream_handoff($1,$2,$3,NULL,'status',$4,NULL) AS result",
      [a.credential, match.template_id, randomUUID(), JSON.stringify(update)],
    )
  ).rows[0]?.result;
  expect(sent).toMatchObject({ stage: 'requested' });
  const inbox = (
    await f.db.query("SELECT app.routed_handoff_read($1,'inbox',NULL,NULL,NULL,true) AS result", [
      b.credential,
    ])
  ).rows[0]?.result;
  expect(inbox).toMatchObject({
    handoffs: [expect.objectContaining({ coordination_update: update })],
  });
  const doc = (
    await f.db.query('SELECT app.send_agent_handoff($1,$2,$3,$4,NULL) AS result', [
      a.credential,
      match.template_id,
      randomUUID(),
      JSON.stringify([{ record_id: randomUUID(), version: 1 }]),
    ])
  ).rows[0]?.result;
  expect(doc).toBeNull();
  await expect(
    f.db.query('SELECT app.draft_direct_handoff($1,$2,$3,$4,NULL)', [
      a.credential,
      match.template_id,
      randomUUID(),
      'Unrestricted text',
    ]),
  ).resolves.toBeDefined();
  expect(
    (
      await f.owner.query(
        'SELECT count(*)::int AS n FROM app.memberships WHERE subject_id IN ($1,$2)',
        [a.id, b.id],
      )
    ).rows[0]?.n,
  ).toBe(0);
  await f.owner.query('UPDATE app.direct_handoff_routes SET disabled=true WHERE id=$1', [
    match.template_id,
  ]);
  expect(await resolve(a.credential, 'Fixture Beta')).toBeNull();
  const after = (
    await f.db.query("SELECT app.routed_handoff_read($1,'inbox',NULL,NULL,NULL,true) AS result", [
      b.credential,
    ])
  ).rows[0]?.result;
  expect(after).toMatchObject({ handoffs: [] });
});

test('directory matching stays within the organization and honors credential revocation', async () => {
  const a = await teammate(f.org, 'Fixture Gamma'),
    b = await teammate(f.org, 'Fixture Delta');
  await f.owner.query(
    'UPDATE app.organization_credentials SET revoked_at=clock_timestamp() WHERE id=$1',
    [b.credential],
  );
  const foreign = await teammate(f.otherOrg, 'Fixture Foreign');
  expect(await resolve(a.credential, 'Fixture Foreign')).toBeNull();
  expect(await resolve(foreign.credential, 'Fixture Gamma')).toBeNull();
  expect(await resolve(a.credential, 'Fixture Delta')).toBeNull();
  expect(await resolve(a.credential, 'Fixture Beta')).not.toBeNull();
  expect(await resolve(a.credential, 'Fixture')).toBeNull();
});

test('an inferred project workstream does not prevent a general teammate update', async () => {
  const a = await teammate(f.org, 'Fixture Scoped Sender');
  const b = await teammate(f.org, 'Fixture General Recipient');
  const c = await teammate(f.org, 'Fixture Scoped Peer');
  await f.owner.query(
    "INSERT INTO app.memberships VALUES($1,$2,$3,'contributor'),($1,$4,$5,'contributor')",
    [f.org, f.project, a.id, f.consumer, c.id],
  );
  const route = randomUUID(),
    stream = randomUUID(),
    chat = 'a'.repeat(64);
  await f.owner.query(
    `INSERT INTO app.direct_handoff_routes(id,organization_id,sender_id,recipient_id,
    source_project_id,destination_project_id,template_name,approved_request,update_environments)
    VALUES($1,$2,$3,$4,$5,$6,'Scoped coordination','Scoped request',ARRAY['staging'])`,
    [route, f.org, a.id, c.id, f.project, f.consumer],
  );
  await f.owner.query(
    "INSERT INTO app.handoff_workstreams(id,organization_id,slug,label) VALUES($1,$2,'fixture-stream','Fixture stream')",
    [stream, f.org],
  );
  await f.owner.query('INSERT INTO app.handoff_workstream_routes VALUES($1,$2)', [stream, route]);
  await f.owner.query(
    'INSERT INTO app.handoff_chat_focus(ref,credential_id,inferred_workstream) VALUES($1,$2,$3)',
    [chat, a.credential, stream],
  );
  const sent = await call(a.token, 'send_to_teammate', {
    recipient: 'Fixture General Recipient',
    session_ref: chat,
    delivery: 'status',
    request_id: randomUUID(),
    update: { environment: 'staging', topic: 'health_check', state: 'ready' },
  });
  expect(sent.stage).toBe('requested');
  const inbox = await call(b.token, 'handoff_inbox', { view: 'inbox' });
  expect(inbox.handoffs).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: sent.id })]),
  );
});
