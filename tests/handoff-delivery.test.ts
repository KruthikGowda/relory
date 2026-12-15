import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { fixture } from './helpers.js';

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

async function person(name: string, project?: string) {
  const id = randomUUID(),
    credential = randomUUID(),
    token = newToken();
  await f.owner.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [id, f.org]);
  await f.owner.query(
    "INSERT INTO app.organization_memberships(organization_id,subject_id,role) VALUES($1,$2,'contributor')",
    [f.org, id],
  );
  await f.owner.query(
    'INSERT INTO app.operator_subject_profiles(organization_id,subject_id,display_name) VALUES($1,$2,$3)',
    [f.org, id, name],
  );
  if (project)
    await f.owner.query("INSERT INTO app.memberships VALUES($1,$2,$3,'contributor')", [
      f.org,
      project,
      id,
    ]);
  await f.owner.query(
    "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,ARRAY['context:read','work:write'],clock_timestamp()+interval '1 hour')",
    [credential, f.org, id, tokenDigest(token)],
  );
  return { id, credential, token };
}
async function actor() {
  const token = newToken(),
    credential = randomUUID();
  await f.owner.query(
    "INSERT INTO app.organization_memberships(organization_id,subject_id,role) VALUES($1,$2,'contributor')",
    [f.org, f.subject],
  );
  await f.owner.query(
    "INSERT INTO app.operator_subject_profiles(organization_id,subject_id,display_name) VALUES($1,$2,'Fixture Sender')",
    [f.org, f.subject],
  );
  await f.owner.query(
    "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,ARRAY['context:read','work:write'],clock_timestamp()+interval '1 hour')",
    [credential, f.org, f.subject, tokenDigest(token)],
  );
  return { token, credential };
}
async function rpc(token: string, name: string, args: object) {
  const r = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      host: '127.0.0.1:3101',
      authorization: 'Bearer ' + token,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'x-relory-tools': 'split',
      'x-relory-checkpoint': '4',
    },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  expect(r.statusCode).toBe(200);
  const result = r.json().result;
  return { error: result.isError === true, ...JSON.parse(result.content[0].text) };
}
async function role(project: string, subject: string) {
  return (
    await f.owner.query('SELECT app.effective_project_role($1,$2) AS role', [project, subject])
  ).rows[0]?.role;
}

test('new named deliveries grant reader access once and replay cannot undo a block', async () => {
  const sender = await actor(),
    recipient = await person('Fixture Recipient', f.consumer),
    route = randomUUID();
  await f.owner.query(
    `INSERT INTO app.direct_handoff_routes(id,organization_id,sender_id,recipient_id,
    source_project_id,destination_project_id,template_name,approved_request,update_environments)
    VALUES($1,$2,$3,$4,$5,$6,'Coordination','Review coordination',ARRAY['staging'])`,
    [route, f.org, f.subject, recipient.id, f.project, f.consumer],
  );
  expect(await role(f.project, recipient.id)).toBeNull();
  const args = {
    recipient: 'Fixture Recipient',
    delivery: 'status',
    request_id: randomUUID(),
    update: { environment: 'staging', topic: 'configuration', state: 'ready' },
  };
  const sent = await rpc(sender.token, 'send_to_teammate', args);
  expect(sent).toMatchObject({ error: false, stage: 'requested' });
  expect(await role(f.project, recipient.id)).toBe('reader');
  const namedNote = await rpc(sender.token, 'send_to_teammate', {
    recipient: 'Fixture Recipient',
    delivery: 'message',
    request_id: randomUUID(),
    project_id: f.project,
    note: 'Please review the project handoff.',
  });
  expect(namedNote).toMatchObject({ error: false, stage: 'requested' });
  const inbox = await rpc(recipient.token, 'handoff_inbox', { view: 'inbox' });
  expect(inbox.handoffs).toContainEqual(
    expect.objectContaining({
      id: namedNote.id,
      project_id: f.project,
      coordination_note: 'Please review the project handoff.',
    }),
  );
  expect(
    await rpc(sender.token, 'send_to_teammate', {
      recipient: 'Fixture Recipient',
      delivery: 'message',
      request_id: randomUUID(),
      project_id: f.consumer,
      note: 'Please review the project handoff.',
    }),
  ).toMatchObject({ error: true });
  expect(inbox.handoffs).toContainEqual(
    expect.objectContaining({ id: sent.id, project_id: f.project }),
  );
  await f.owner.query(
    "UPDATE app.handoff_access SET access='blocked',expires_at=clock_timestamp(),decided_at=clock_timestamp() WHERE project_id=$1 AND subject_id=$2",
    [f.project, recipient.id],
  );
  expect(await rpc(sender.token, 'send_to_teammate', args)).toMatchObject({ id: sent.id });
  expect(await role(f.project, recipient.id)).toBeNull();
  expect(
    await rpc(sender.token, 'send_to_teammate', { ...args, request_id: randomUUID() }),
  ).toMatchObject({ stage: 'requested' });
  expect(await role(f.project, recipient.id)).toBeNull();
});

test('default project notes carry only authorized memory references and never restore a denied grant', async () => {
  const sender = {
    credential: (
      await f.owner.query('SELECT id FROM app.organization_credentials WHERE subject_id=$1', [
        f.subject,
      ])
    ).rows[0]?.id,
  };
  // A separate sender credential is available through the original fixture actor.
  expect(sender.credential).toBeDefined();
  const recipient = await person('Fixture General Recipient');
  const token = newToken(),
    cred = randomUUID();
  await f.owner.query(
    "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,ARRAY['context:read','work:write'],clock_timestamp()+interval '1 hour')",
    [cred, f.org, f.subject, tokenDigest(token)],
  );
  const record = randomUUID();
  await f.owner.query(
    "INSERT INTO app.records(organization_id,project_id,id,kind,current_version,state,audience,expires_at,created_by) VALUES($1,$2,$3,'decision',1,'accepted','project',clock_timestamp()+interval '1 day',$4)",
    [f.org, f.project, record, f.subject],
  );
  await f.owner.query(
    "INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,paths,state,created_by) VALUES($1,$2,$3,1,'Fixture decision','Private fixture body','{}','accepted',$4)",
    [f.org, f.project, record, f.subject],
  );
  const args = {
    recipient: 'Fixture General Recipient',
    delivery: 'message',
    request_id: randomUUID(),
    project_id: f.project,
    note: 'Please review the project decision.',
    memory_ref: { id: record, version: 1 },
  };
  const sent = await rpc(token, 'send_to_teammate', args);
  expect(sent).toMatchObject({ error: false, stage: 'requested' });
  const inbox = await rpc(recipient.token, 'handoff_inbox', { view: 'inbox' });
  expect(inbox.handoffs).toContainEqual(
    expect.objectContaining({
      id: sent.id,
      project_id: f.project,
      coordination_note: args.note,
      memory_reference: args.memory_ref,
    }),
  );
  expect(JSON.stringify(inbox)).not.toContain('Private fixture body');
  await f.owner.query('UPDATE app.records SET restricted=true WHERE id=$1', [record]);
  const restricted = await rpc(recipient.token, 'handoff_inbox', { view: 'inbox' });
  expect(JSON.stringify(restricted)).not.toContain(record);
  await f.owner.query('UPDATE app.records SET restricted=false WHERE id=$1', [record]);
  await f.owner.query(
    "UPDATE app.handoff_access SET access='blocked',expires_at=clock_timestamp(),decided_at=clock_timestamp() WHERE project_id=$1 AND subject_id=$2",
    [f.project, recipient.id],
  );
  expect(await rpc(token, 'send_to_teammate', args)).toMatchObject({ id: sent.id });
  const after = await rpc(recipient.token, 'handoff_inbox', { view: 'inbox' });
  expect(JSON.stringify(after)).not.toContain(record);
  expect(after.handoffs).toContainEqual(
    expect.objectContaining({ id: sent.id, reference_withheld: true }),
  );
  expect(await role(f.project, recipient.id)).toBeNull();
  expect(
    await rpc(token, 'send_to_teammate', {
      ...args,
      note: 'api_key=synthetic-secret-value-123456789',
    }),
  ).toMatchObject({ error: true });
  expect(await rpc(token, 'send_to_teammate', { ...args, project_id: f.foreign })).toMatchObject({
    error: true,
  });
});
