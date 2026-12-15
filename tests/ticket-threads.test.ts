import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { ContextService } from '../packages/application/src/index.js';
import { buildAdminDashboard } from '../scripts/admin-dashboard-app.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { fixture } from './helpers.js';
import {
  claudeHandoffConnection,
  nativeHandoffPrompt,
  withCodexHandoffs,
} from './direct-handoff-clients.js';
import {
  compareTicketModelPrompts,
  rehearseClaudeMcpTool,
  rehearseClaudeTicketTool,
} from './ticket-thread-model.js';

let fixtureData: Awaited<ReturnType<typeof fixture>>;
let server: Awaited<ReturnType<typeof buildApp>>;
let origin: string;
const logs: string[] = [];
const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'x-relory-checkpoint': '4',
  'x-relory-tools': 'split',
};
const scopes = ['context:read', 'work:write'];
type Person = { id: string; project: string; token: string; credential: string };
type Json = Record<string, unknown>;
const label = 'Gateway Lead';
const decision = 'Use canary window AMBER-17 for the staging rollout.';
const blocker = 'Staging gateway health check is pending.';

beforeAll(async () => {
  fixtureData = await fixture();
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  if (!address || typeof address === 'string') throw Error('Expected loopback port');
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  );
  origin = `http://127.0.0.1:${address.port}`;
  server = await buildApp({
    db: fixtureData.db,
    publicUrl: origin,
    directComposeOrigin: 'https://compose.example.test',
    rateLimit: 20000,
    logger: true,
    logStream: { write: (entry) => logs.push(entry) },
  });
  await server.listen({ host: '127.0.0.1', port: address.port });
});

afterAll(async () => {
  await server?.close();
  await fixtureData?.db.close();
});

async function access(
  id: string,
  project: string,
  permissions = scopes,
  org = fixtureData.org,
): Promise<Person> {
  const credential = randomUUID(),
    token = newToken();
  await fixtureData.owner.query(
    `INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at)
    VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour')`,
    [credential, org, id, tokenDigest(token), permissions],
  );
  return { id, project, token, credential };
}

async function person(name: string, project: string) {
  const id = randomUUID(),
    org = fixtureData.org;
  await fixtureData.owner.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
    id,
    org,
  ]);
  await fixtureData.owner.query(
    "INSERT INTO app.organization_memberships(organization_id,subject_id,role) VALUES($1,$2,'contributor')",
    [org, id],
  );
  await fixtureData.owner.query("INSERT INTO app.memberships VALUES($1,$2,$3,'contributor')", [
    org,
    project,
    id,
  ]);
  await fixtureData.owner.query(
    'INSERT INTO app.operator_subject_profiles(organization_id,subject_id,display_name) VALUES($1,$2,$3)',
    [org, id, name],
  );
  return access(id, project);
}

async function thread(ticket: string, people: Person[], facts: string[]) {
  const id = randomUUID(),
    lead = people[0]!.id,
    org = fixtureData.org;
  await fixtureData.owner.query(
    `INSERT INTO app.ticket_threads(id,organization_id,ticket,title,objective,lead_id,owner_id)
    VALUES($1,$2,$3,'Staging rollout','Coordinate frontend and gateway staging validation.',$4,$4)`,
    [id, org, ticket, lead],
  );
  for (const actor of people)
    await fixtureData.owner.query(
      'INSERT INTO app.ticket_thread_members(organization_id,thread_id,subject_id,project_id) VALUES($1,$2,$3,$4)',
      [org, id, actor.id, actor.project],
    );
  const factIds = [];
  for (const [i, value] of facts.entries()) {
    const factId = randomUUID();
    await fixtureData.owner.query(
      'INSERT INTO app.ticket_thread_facts(id,thread_id,label,body) VALUES($1,$2,$3,$4)',
      [factId, id, `Staging fact ${i + 1}`, value],
    );
    factIds.push(factId);
  }
  await fixtureData.owner.query('UPDATE app.ticket_threads SET sealed=true WHERE id=$1', [id]);
  return { id, factIds };
}

async function sharedGitLabRecord(sender: Person, recipient: Person, content: string) {
  const record = randomUUID();
  const provider = randomUUID();
  await fixtureData.owner.query(
    "INSERT INTO app.memberships VALUES($1,$2,$3,'reader') ON CONFLICT DO NOTHING",
    [fixtureData.org, sender.project, recipient.id],
  );
  await fixtureData.owner.query(
    `INSERT INTO app.source_registry(id,organization_id,project_id,source_type,source_ref,
      webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag)
      VALUES($1,$2,$3,'gitlab_project',$4,decode(repeat('00',32),'hex'),
      decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'))`,
    [provider, fixtureData.org, sender.project, `synthetic/notes-${provider}`],
  );
  for (const [index, person] of [sender, recipient].entries()) {
    await fixtureData.owner.query(
      'INSERT INTO app.source_gitlab_subjects(organization_id,project_id,source_id,subject_id,gitlab_user_id) VALUES($1,$2,$3,$4,$5)',
      [fixtureData.org, sender.project, provider, person.id, index + 101],
    );
  }
  await fixtureData.owner.query(
    `UPDATE app.source_registry SET all_project_members_authorized=true,
    gitlab_acl_authorized=true,gitlab_acl_checked_at=clock_timestamp() WHERE id=$1`,
    [provider],
  );
  await fixtureData.owner.query(
    `INSERT INTO app.records(organization_id,project_id,id,kind,current_version,state,audience,expires_at,created_by)
      VALUES($1,$2,$3,'api_contract',1,'accepted','project',clock_timestamp()+interval '1 hour',$4)`,
    [fixtureData.org, sender.project, record, sender.id],
  );
  await fixtureData.owner.query(
    `INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,paths,state,created_by)
      VALUES($1,$2,$3,1,'Fixture contract',$5,ARRAY['routes.ts'],'accepted',$4)`,
    [fixtureData.org, sender.project, record, sender.id, content],
  );
  await fixtureData.owner.query(
    'INSERT INTO app.source_record_lineage(organization_id,project_id,source_id,record_id) VALUES($1,$2,$3,$4)',
    [fixtureData.org, sender.project, provider, record],
  );
  return { record, provider };
}

const http = (person: Person | undefined, path: string, args: Json) =>
  fetch(origin + path, {
    method: 'POST',
    headers: { ...headers, ...(person ? { authorization: 'Bearer ' + person.token } : {}) },
    body: JSON.stringify(args),
  });
const call = async (person: Person, name: string, args: Json = {}) => {
  const response = await http(person, '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  const result = (await response.json()).result;
  return { error: !!result.isError, ...JSON.parse(result.content[0].text) };
};
const read = (actor: Person, id: string, extra: Json = {}) =>
  call(actor, 'ticket_threads', { view: 'brief', thread_id: id, ...extra });
const post = (actor: Person, thread_id: string, action: string, fields: Json = {}) =>
  call(actor, 'update_ticket_thread', { thread_id, action, request_id: randomUUID(), ...fields });
const prompt = (actor: Person) =>
  http(actor, '/v1/context_hook', {
    event: 'prompt',
    harness: 'claude',
    client_session_id: randomUUID(),
  });

test('one ticket, three people and two repos preserve exact context through a small fresh-session brief', async () => {
  const frontend = await person('Frontend Lead', fixtureData.project);
  const ops = await person('DevOps Pilot', fixtureData.consumer);
  const reviewer = await person(label, fixtureData.consumer);
  const outsider = await person('Uninvited Engineer', fixtureData.consumer);
  await fixtureData.owner.query(
    "INSERT INTO app.organization_memberships(organization_id,subject_id,role) VALUES($1,$2,'reader')",
    [fixtureData.otherOrg, fixtureData.otherSubject],
  );
  const foreign = await access(
    fixtureData.otherSubject,
    fixtureData.foreign,
    ['context:read'],
    fixtureData.otherOrg,
  );
  const readonly = await access(ops.id, ops.project, ['context:read']);
  const {
    id,
    factIds: [questionFact, answerFact, decisionFact, blockerFact],
  } = await thread(
    'PILOT-301',
    [frontend, ops, reviewer],
    [
      'What should frontend check before staging?',
      'Confirm the preview route before opening the pilot.',
      decision,
      blocker,
    ],
  );
  const actions = await http(frontend, '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: {},
  });
  const tools = (await actions.json()).result.tools;
  expect(tools.find((t: Json) => t.name === 'ticket_threads').annotations.readOnlyHint).toBe(true);
  expect(tools.find((t: Json) => t.name === 'update_ticket_thread').annotations.readOnlyHint).toBe(
    false,
  );

  expect(await post(frontend, id, 'question', { fact_id: questionFact })).toMatchObject({ seq: 1 });
  expect(await post(ops, id, 'reply', { fact_id: answerFact, reply_to: 1 })).toMatchObject({
    seq: 2,
  });
  expect(await post(reviewer, id, 'decision', { fact_id: decisionFact })).toMatchObject({ seq: 3 });
  expect(await post(ops, id, 'blocked', { fact_id: blockerFact })).toMatchObject({ seq: 4 });
  expect(
    await post(ops, id, 'assign', { assignee_id: reviewer.id, expected_revision: 4 }),
  ).toMatchObject({ error: true, code: 'NOT_FOUND' });
  expect(
    await post(frontend, id, 'assign', { assignee_id: reviewer.id, expected_revision: 3 }),
  ).toMatchObject({ error: true, code: 'TICKET_THREAD_CONFLICT' });
  expect(
    await post(frontend, id, 'assign', { assignee_id: reviewer.id, expected_revision: 4 }),
  ).toMatchObject({ seq: 5 });
  const notice = (await prompt(reviewer)).json();
  expect(await notice).toEqual(
    expect.objectContaining({ systemMessage: expect.stringContaining('unread ticket threads') }),
  );
  for (const harness of ['claude', 'codex'] as const)
    expect(await nativeHandoffPrompt(origin + '/mcp', reviewer.token, harness)).toEqual({
      systemMessage: expect.stringContaining('unread ticket threads'),
    });

  for (const harness of ['claude', 'codex'] as const) {
    const automatic = await nativeHandoffPrompt(
      origin + '/mcp',
      reviewer.token,
      harness,
      'Unregistered repo',
      'Open PILOT-301',
    );
    expect(automatic.hookSpecificOutput.additionalContext).toContain(decision);
    expect(automatic.hookSpecificOutput.additionalContext).toContain(blocker);
    expect(Buffer.byteLength(automatic.hookSpecificOutput.additionalContext)).toBeLessThanOrEqual(
      2400,
    );
    const forbidden = await nativeHandoffPrompt(
      origin + '/mcp',
      outsider.token,
      harness,
      'Unregistered repo',
      'Open PILOT-301',
    );
    expect(JSON.stringify(forbidden)).not.toContain(decision);
  }
  for (let batch = 0; batch < 5; batch++) {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        post(index % 2 === 0 ? ops : reviewer, id, 'acknowledge'),
      ),
    );
    expect(results.every((r) => !r.error)).toBe(true);
  }
  const fresh = await access(ops.id, ops.project);
  const brief =
    process.env.RELORY_TEST_NATIVE_HANDOFFS === '1'
      ? await withCodexHandoffs('codex', origin + '/mcp', fresh.token, (tool) =>
          tool('ticket_threads', { view: 'brief', thread_id: id }),
        )
      : await read(fresh, id);
  if (process.env.RELORY_TEST_NATIVE_HANDOFFS === '1')
    await claudeHandoffConnection(origin + '/mcp', reviewer.token);
  expect(brief).toMatchObject({
    revision: 55,
    owner: label,
    owner_seq: 5,
    owner_active: true,
    decisions: [expect.objectContaining({ seq: 3, text: decision })],
    blockers: [expect.objectContaining({ seq: 4, text: blocker })],
    open_questions: [],
  });
  const unchanged = await read(fresh, id, { if_snapshot: brief.snapshot });
  expect(unchanged).toMatchObject({ unchanged: true, revision: 55 });
  expect(unchanged.decisions).toBeUndefined();
  const events = [];
  let after = 0;
  for (;;) {
    const page = await call(fresh, 'ticket_threads', { view: 'events', thread_id: id, after });
    events.push(...page.events);
    if (!page.has_more) break;
    after = page.next_after;
  }
  expect(events.map((event) => event.seq)).toEqual(Array.from({ length: 55 }, (_, i) => i + 1));
  expect(events[2].text).toBe(decision);
  expect(Buffer.byteLength(JSON.stringify(brief))).toBeLessThan(
    Buffer.byteLength(JSON.stringify(events)) / 2,
  );
  if (process.env.RELORY_TEST_CLAUDE_TOOL === '1')
    await rehearseClaudeTicketTool(origin + '/mcp', reviewer.token, id, decision);
  if (process.env.RELORY_TEST_TICKET_MODEL === '1')
    await compareTicketModelPrompts(
      brief,
      events,
      {
        owner: label,
        decision,
        blocker,
        decisionSeq: 3,
      },
      { endpoint: origin + '/mcp', token: fresh.token, threadId: id },
    );

  const response = await http(fresh, '/v1/ticket_threads', { view: 'brief', thread_id: id });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect((await response.json()).snapshot).toBe(brief.snapshot);
  expect(
    (await http(undefined, '/v1/ticket_threads', { view: 'brief', thread_id: id })).status,
  ).toBe(401);
  for (const actor of [outsider, foreign]) {
    for (const path of ['/v1/ticket_threads', '/v1/ticket_thread_update'])
      expect(
        (
          await http(
            actor,
            path,
            path.endsWith('_update')
              ? { thread_id: id, action: 'seen', expected_revision: 55 }
              : { view: 'brief', thread_id: id, if_snapshot: brief.snapshot },
          )
        ).status,
      ).toBe(404);
    await expect((await prompt(actor)).json()).resolves.not.toHaveProperty('systemMessage');
  }
  expect(await post(readonly, id, 'acknowledge')).toMatchObject({ error: true, code: 'NOT_FOUND' });
  expect(
    await call(ops, 'context', {
      operation: 'get_context',
      input: { project: fixtureData.project, query: 'staging' },
    }),
  ).toMatchObject({ error: true, code: 'FORBIDDEN' });
  const canary = 'PRIVATE_TICKET_SOURCE_CANARY';
  const attempt = await post(ops, id, 'decision', {
    fact_id: decisionFact,
    content: canary,
    participants: [outsider.id],
  });
  expect(attempt.code).toBe('INVALID_INPUT');
  expect(JSON.stringify(attempt)).not.toContain(canary);
  await expect(
    fixtureData.owner.query(
      'INSERT INTO app.ticket_thread_members(organization_id,thread_id,subject_id,project_id) VALUES($1,$2,$3,$4)',
      [fixtureData.org, id, outsider.id, outsider.project],
    ),
  ).rejects.toThrow();
  expect(logs.join('')).not.toContain(canary);
  expect(logs.join('')).not.toContain(fresh.token);
  expect(logs.join('')).not.toContain(decision);
  await fixtureData.owner.query(
    'UPDATE app.ticket_thread_members SET disabled=true WHERE thread_id=$1 AND subject_id=$2',
    [id, reviewer.id],
  );
  expect(
    (
      await http(reviewer, '/v1/ticket_threads', {
        view: 'brief',
        thread_id: id,
        if_snapshot: brief.snapshot,
      })
    ).status,
  ).toBe(404);
  const changed = await read(fresh, id, { if_snapshot: brief.snapshot });
  expect(changed).toMatchObject({ owner_active: false, revision: 55 });
  expect(changed.snapshot).not.toBe(brief.snapshot);
}, 150000);

test('expanded pilot supports multiple projects and sessions without widening the audience', async () => {
  const project = randomUUID();
  await fixtureData.owner.query(
    "INSERT INTO app.projects(id,organization_id,name) VALUES($1,$2,'Gateway')",
    [project, fixtureData.org],
  );
  const projects = [fixtureData.project, fixtureData.consumer, fixtureData.unrelated, project];
  const people = [];
  for (let i = 0; i < 12; i++)
    people.push(await person(`Participant ${i + 1}`, projects[i % projects.length]!));
  const { id } = await thread('PILOT-302', people, []);
  const other = await thread('PILOT-303', [people[0]!, people[1]!], []);
  const secondSession = await access(people[0]!.id, people[0]!.project);
  const nonce = randomUUID();
  const change = { thread_id: id, action: 'acknowledge', request_id: nonce };
  const retry = await Promise.all([
    call(people[0]!, 'update_ticket_thread', change),
    call(secondSession, 'update_ticket_thread', change),
  ]);
  expect(retry.map((r) => r.seq)).toEqual([1, 1]);
  expect(
    await call(secondSession, 'update_ticket_thread', { ...change, action: 'ready' }),
  ).toMatchObject({ error: true, code: 'TICKET_THREAD_CONFLICT' });

  const results = await Promise.all(people.map((actor) => post(actor, id, 'ready')));
  expect(results.map((r) => r.seq).sort((a, b) => a - b)).toEqual(
    Array.from({ length: 12 }, (_, i) => i + 2),
  );
  const page = await call(people[11]!, 'ticket_threads', {
    view: 'events',
    thread_id: id,
    after: 10,
  });
  expect(page.events.map((event: Json) => event.seq)).toEqual([11, 12, 13]);
  expect((await read(people[11]!, id)).participants).toHaveLength(12);
  if (process.env.RELORY_TEST_NATIVE_HANDOFFS === '1') {
    const nativeBriefs = await Promise.all(
      [people[2]!, people[6]!, secondSession].map((actor) =>
        withCodexHandoffs('codex', origin + '/mcp', actor.token, (tool) =>
          tool('ticket_threads', { view: 'brief', thread_id: id }),
        ),
      ),
    );
    expect(nativeBriefs.map((brief) => brief.revision)).toEqual([13, 13, 13]);
  }
  expect((await call(people[11]!, 'ticket_threads')).threads).toEqual([
    expect.objectContaining({ id, unread: true }),
  ]);
  expect(
    (await http(people[11]!, '/v1/ticket_threads', { view: 'brief', thread_id: other.id })).status,
  ).toBe(404);
  const seen = await http(people[11]!, '/v1/ticket_thread_update', {
    thread_id: id,
    action: 'seen',
    expected_revision: 13,
  });
  expect((await seen.json()).seen_through).toBe(13);
  expect((await call(people[11]!, 'ticket_threads')).threads[0].unread).toBe(false);
  await fixtureData.owner.query(
    'DELETE FROM app.memberships WHERE project_id=$1 AND subject_id=$2',
    [people[11]!.project, people[11]!.id],
  );
  expect(
    (await http(people[11]!, '/v1/ticket_threads', { view: 'brief', thread_id: id })).status,
  ).toBe(404);
  expect((await call(people[11]!, 'ticket_threads')).error).toBe(true);
  await fixtureData.owner.query(
    'UPDATE app.organization_credentials SET revoked_at=clock_timestamp() WHERE id=$1',
    [secondSession.credential],
  );
  expect(
    (await http(secondSession, '/v1/ticket_threads', { view: 'brief', thread_id: id })).status,
  ).toBe(401);

  await expect(
    fixtureData.db.query('SELECT * FROM app.ticket_thread_events'),
  ).rejects.toMatchObject({ code: '42501' });
  await expect(
    fixtureData.db.query('SELECT * FROM app.ticket_thread_members'),
  ).rejects.toMatchObject({ code: '42501' });
});

test('exact document text crosses only its existing audience with explicit redactions', async () => {
  const sender = await person('Document Sender', fixtureData.project);
  const recipient = await person('Document Recipient', fixtureData.consumer);
  const outsider = await person('Document Outsider', fixtureData.consumer);
  const route = randomUUID();
  const reverse = randomUUID();
  await fixtureData.owner.query(
    `INSERT INTO app.direct_handoff_routes
      (id,organization_id,sender_id,recipient_id,source_project_id,destination_project_id,template_name,approved_request,update_environments)
      VALUES($1,$2,$3,$4,$5,$6,'Direct document','Shared staging coordination',ARRAY['staging']),
            ($7,$2,$4,$3,$6,$5,'Direct reply','Shared staging coordination',ARRAY['staging'])`,
    [route, fixtureData.org, sender.id, recipient.id, sender.project, recipient.project, reverse],
  );
  const safe = Array.from(
    { length: 8 },
    (_, i) =>
      `Deployment handoff section ${i + 1}. ` +
      (i === 0
        ? 'Check GET /v1/orders/41872 using synthetic record 876a39b2-0c71-4eab-a4fa-3df62158de90. ' +
          'SQL example: SELECT id FROM orders WHERE id = 41872; '
        : '') +
      'Frontend can validate the gateway during the staging canary. '
        .repeat(i === 0 ? 8 : 11)
        .trim(),
  );
  const credentialLine =
    ['api', 'key'].join('_') + ' = ' + ['synthetic', 'fixture', 'value'].join('-');
  const privateLine = 'Only the sender is allowed to see this project fact.';
  const personalLine = 'customer_name: Synthetic Person';
  const shared = await thread(
    'DOC-1',
    [sender, recipient],
    [...safe, credentialLine, personalLine],
  );
  const locked = await thread('DOC-2', [sender], [privateLine]);
  const allSections = [
    ...shared.factIds.map((fact_id) => ({ fact_id })),
    { fact_id: locked.factIds[0] },
  ];
  const input = { template_id: route, request_id: randomUUID(), sections: allSections };
  const expected = [...safe, '[redacted]', '[redacted]', '[redacted]'].join('\n\n');
  expect(Buffer.byteLength(expected)).toBeGreaterThan(5000);
  expect(Buffer.byteLength(expected)).toBeLessThan(8000);
  expect(
    await call(sender, 'send_handoff_document', {
      ...input,
      sections: [{ fact_id: shared.factIds[0], body: 'Forged content' }],
    }),
  ).toMatchObject({ error: true, code: 'INVALID_INPUT' });
  expect(
    await call(sender, 'send_handoff_document', {
      ...input,
      sections: [...allSections, { redacted: 'private_artifact' }],
    }),
  ).toMatchObject({ error: true, code: 'INVALID_INPUT' });
  expect(await call(outsider, 'send_handoff_document', input)).toMatchObject({ error: true });

  const receipt = await call(sender, 'send_handoff_document', input);
  expect(receipt).toMatchObject({
    error: false,
    stage: 'requested',
    redactions: ['sensitive_content', 'unverified_access'],
    sharing_guidance: expect.stringContaining('approved Slack channel'),
  });
  expect(receipt).not.toHaveProperty('document_parts');
  expect(await call(sender, 'send_handoff_document', input)).toEqual(receipt);
  const inbox = await call(recipient, 'handoff_inbox');
  expect(inbox).toMatchObject({
    recipient_action_policy: { grants_execution: false, requires_recipient_confirmation: true },
    handoffs: expect.arrayContaining([
      expect.objectContaining({
        id: receipt.id,
        request: expected,
        redactions: receipt.redactions,
      }),
    ]),
  });
  for (const omitted of [credentialLine, privateLine, personalLine]) {
    expect(JSON.stringify(inbox)).not.toContain(omitted);
    expect(JSON.stringify(receipt)).not.toContain(omitted);
  }
  expect(await call(outsider, 'handoff_inbox')).toMatchObject({ handoffs: [] });

  if (process.env.RELORY_TEST_NATIVE_HANDOFFS === '1') {
    await rehearseClaudeMcpTool(origin + '/mcp', sender.token, {
      tool: 'send_handoff_document',
      input,
      expected: 'unverified_access',
    });
    await rehearseClaudeMcpTool(origin + '/mcp', recipient.token, {
      tool: 'handoff_inbox',
      input: {},
      expected: 'Deployment handoff section 8.',
    });
    await withCodexHandoffs('codex', origin + '/mcp', sender.token, async (tool) => {
      expect(await tool('send_handoff_document', input)).toMatchObject({ id: receipt.id });
    });
    await withCodexHandoffs('codex', origin + '/mcp', recipient.token, async (tool) => {
      expect(await tool('handoff_inbox', {})).toMatchObject({
        handoffs: expect.arrayContaining([
          expect.objectContaining({ id: receipt.id, request: expected }),
        ]),
      });
    });
  }
  if (process.env.RELORY_TEST_POSTMAN_HANDOFFS === '1') {
    const { stdout } = await promisify(execFile)(
      'postman',
      [
        'request',
        'POST',
        origin + '/mcp',
        '--response-only',
        '--no-report-events',
        '--header',
        'Content-Type:application/json',
        '--header',
        'Accept:application/json, text/event-stream',
        '--header',
        'Authorization:Bearer ' + recipient.token,
        '--body',
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'handoff_inbox',
            arguments: {},
          },
        }),
      ],
      { timeout: 10000 },
    );
    const responseLine = stdout
      .split('\n')
      .map((line) => line.trim().replace(/^data:\s*/, ''))
      .find((line) => line.startsWith('{') && line.includes('"jsonrpc"'));
    expect(responseLine).toBeDefined();
    const result = JSON.parse(responseLine!).result;
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      handoffs: expect.arrayContaining([
        expect.objectContaining({ id: receipt.id, request: expected }),
      ]),
    });
  }
  const reply = {
    template_id: reverse,
    request_id: randomUUID(),
    sections: [{ fact_id: shared.factIds[0] }],
    reply_to: receipt.id,
  };
  expect(await call(recipient, 'send_handoff_document', reply)).toMatchObject({
    stage: 'confirmation_required',
  });
  const sentReply = await call(recipient, 'send_handoff_document', {
    ...reply,
    reply_decision: 'yes',
  });
  expect(sentReply).toMatchObject({ error: false, stage: 'requested' });
  expect(await call(sender, 'handoff_inbox')).toMatchObject({
    handoffs: expect.arrayContaining([
      expect.objectContaining({ id: sentReply.id, reply_to: receipt.id, request: safe[0] }),
    ]),
  });
  await fixtureData.owner.query(
    'UPDATE app.ticket_thread_members SET disabled=true WHERE thread_id=$1 AND subject_id=$2',
    [shared.id, recipient.id],
  );
  const withdrawn = await call(recipient, 'handoff_inbox');
  expect(withdrawn).toMatchObject({
    handoffs: expect.arrayContaining([
      expect.objectContaining({
        id: receipt.id,
        request: Array.from({ length: 11 }, () => '[redacted]').join('\n\n'),
      }),
    ]),
  });
  expect(JSON.stringify(logs)).not.toContain(safe[0]);
  expect(JSON.stringify(logs)).not.toContain(credentialLine);
}, 90000);

test('native direct compose only delivers after the authenticated browser sends the redacted note', async () => {
  const sender = await person('Compose Sender', fixtureData.project);
  const recipient = await person('Robin Fixture', fixtureData.consumer);
  const outsider = await person('Compose Outsider', fixtureData.consumer);
  const route = randomUUID();
  await fixtureData.owner.query(
    `INSERT INTO app.direct_handoff_routes
      (id,organization_id,sender_id,recipient_id,source_project_id,destination_project_id,template_name,approved_request,update_environments)
      VALUES($1,$2,$3,$4,$5,$6,'Direct compose','Cross-project handoff',ARRAY['staging'])`,
    [route, fixtureData.org, sender.id, recipient.id, sender.project, recipient.project],
  );
  await expect(call(sender, 'open_direct_compose', { template_id: route })).resolves.toMatchObject({
    error: true,
  });
  await fixtureData.owner.query('INSERT INTO app.direct_compose_routes VALUES($1)', [route]);
  await fixtureData.owner.query('INSERT INTO app.control_login_bindings VALUES(session_user,$1)', [
    fixtureData.org,
  ]);
  const ops = new ContextService({ ...fixtureData.db, query: fixtureData.owner.query });
  const consoleToken = newToken();
  const admin = await buildAdminDashboard({
    token: consoleToken,
    origin,
    staticRoot: new URL('../apps/admin/public', import.meta.url).pathname,
    snapshot: async () => ({}),
    control: { service: ops, publicMcpUrl: origin + '/mcp' },
  });
  const post = (url: string, payload: object, cookie?: string, from = origin) =>
    admin.inject({
      method: 'POST',
      url,
      payload,
      headers: {
        host: new URL(origin).host,
        origin: from,
        ...(cookie ? { cookie } : {}),
      },
    });
  const args = { template_id: route };
  const { record, provider } = await sharedGitLabRecord(
    sender,
    recipient,
    'Synthetic route information.',
  );
  const natural = {
    template_id: route,
    source: { id: record, version: 1 },
  };
  try {
    expect(await call(outsider, 'open_direct_compose', args)).toMatchObject({ error: true });
    expect(
      await call(sender, 'open_direct_compose', { ...args, note: 'Spoofed browser note' }),
    ).toMatchObject({ error: true, code: 'INVALID_INPUT' });
    const opened = await call(sender, 'open_direct_compose', natural);
    expect(opened).toMatchObject({ error: false });
    const url = new URL(opened.compose_url as string);
    expect(url.origin).toBe('https://compose.example.test');
    expect(url.pathname).toBe('/admin/direct-compose');
    expect(url.search).toBe('');
    const link = url.hash.slice(1);
    expect(await call(recipient, 'handoff_inbox')).toMatchObject({ handoffs: [] });
    await expect(
      fixtureData.db.query('SELECT app.control_direct_compose($1,$2,false)', [
        tokenDigest(link),
        'Unauthorized',
      ]),
    ).rejects.toMatchObject({ code: '42501' });
    const protectedPath = '/admin/direct-compose/send';
    expect((await post(protectedPath, { link, note: 'No cookie' })).statusCode).toBe(401);
    const login = await post('/admin/login', { token: consoleToken });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const unrelated = await call(sender, 'open_direct_compose', {
      ...natural,
      source: { id: randomUUID(), version: 1 },
    });
    const unrelatedLink = new URL(unrelated.compose_url as string).hash.slice(1);
    expect(
      (await post('/admin/direct-compose/info', { link: unrelatedLink }, cookie)).json(),
    ).toMatchObject({ verified_reference: false });
    expect(
      (await post(protectedPath, { link, note: 'Cross-origin' }, cookie, 'https://other.example'))
        .statusCode,
    ).toBe(403);
    expect((await post('/admin/direct-compose/info', { link }, cookie)).json()).toMatchObject({
      recipient: 'Robin Fixture',
      sender: 'Compose Sender',
      verified_reference: true,
    });
    expect((await post(protectedPath, { link, note: 'é'.repeat(4100) }, cookie)).statusCode).toBe(
      400,
    );

    const publicPart = [
      'Check GET /v1/orders/41872.',
      'Reference UUID 876a39b2-0c71-4eab-a4fa-3df62158de90.',
      'SQL example: SELECT id FROM orders WHERE id = 41872;',
      'Check the canary response before replying. '.repeat(125).trim(),
    ].join('\n');
    const pii = 'customer_name: Synthetic Person';
    const credential =
      ['api', 'key'].join('_') + ' = ' + ['synthetic', 'fixture', 'value'].join('-');
    const note = [publicPart, pii, credential].join('\n');
    expect(Buffer.byteLength(note)).toBeGreaterThan(5000);
    const sent = (await post(protectedPath, { link, note }, cookie)).json();
    expect(sent).toMatchObject({
      stage: 'sent',
      redacted: true,
      sharing_guidance: expect.stringContaining('Slack'),
    });
    expect(
      (await post(protectedPath, { link, note: 'Replay changed text' }, cookie)).json(),
    ).toMatchObject({ id: sent.id, stage: 'sent' });
    const inbox = await call(recipient, 'handoff_inbox');
    expect(inbox).toMatchObject({
      recipient_action_policy: { grants_execution: false, requires_recipient_confirmation: true },
      handoffs: [
        expect.objectContaining({
          id: sent.id,
          request: publicPart + '\n[redacted]\n[redacted]',
          provenance: 'operator_browser_composition',
          verified_reference: { id: record, version: 1 },
          request_flags: ['sensitive_details_withheld'],
        }),
      ],
    });
    expect(JSON.stringify(inbox)).not.toContain(pii);
    expect(JSON.stringify(inbox)).not.toContain(credential);
    expect(JSON.stringify(logs)).not.toContain(publicPart);
    expect(
      (
        await fixtureData.owner.query(
          'SELECT count(*)::integer AS total FROM app.direct_handoff_drafts',
        )
      ).rows[0]?.total,
    ).toBe(0);

    if (process.env.RELORY_TEST_NATIVE_HANDOFFS === '1') {
      await rehearseClaudeMcpTool(origin + '/mcp', sender.token, {
        tool: 'open_direct_compose',
        input: natural,
        expected: 'compose_url',
      });
      await rehearseClaudeMcpTool(origin + '/mcp', recipient.token, {
        tool: 'handoff_inbox',
        input: {},
        expected: 'GET /v1/orders/41872',
      });
      await withCodexHandoffs('codex', origin + '/mcp', sender.token, async (tool) => {
        expect(await tool('open_direct_compose', natural)).toMatchObject({
          compose_url: expect.stringContaining('/admin/direct-compose#'),
        });
      });
      await withCodexHandoffs('codex', origin + '/mcp', recipient.token, async (tool) => {
        expect(await tool('handoff_inbox', {})).toMatchObject({
          handoffs: [expect.objectContaining({ request: publicPart + '\n[redacted]\n[redacted]' })],
        });
      });
    }

    const tracking = { action: 'view', handoff_id: sent.id };
    expect(await call(sender, 'handoff_progress', tracking)).toMatchObject({
      owner: recipient.id,
      recipient_has_read: false,
      awaiting_reply_from: recipient.id,
      section_count: 2,
    });
    expect(
      await call(recipient, 'manage_handoff', {
        action: 'mark_seen',
        handoff_id: sent.id,
        expected_version: 1,
      }),
    ).toMatchObject({ error: false });
    expect(await call(sender, 'handoff_progress', tracking)).toMatchObject({
      recipient_has_read: true,
    });
    expect(await call(outsider, 'handoff_progress', tracking)).toMatchObject({ error: true });
    await fixtureData.owner.query(
      "UPDATE app.memberships SET role='maintainer' WHERE project_id=$1 AND subject_id=$2",
      [fixtureData.consumer, outsider.id],
    );
    await fixtureData.owner.query('INSERT INTO app.handoff_observers VALUES($1,$2)', [
      sent.id,
      outsider.id,
    ]);
    const observed = await call(outsider, 'handoff_progress', { action: 'observed' });
    expect(observed).toMatchObject({
      threads: [expect.objectContaining({ thread_id: sent.id, scope: 'observer' })],
    });
    expect(JSON.stringify(observed)).not.toContain(publicPart);
    expect(
      await call(outsider, 'handoff_progress', { ...tracking, action: 'assign', owner: 'sender' }),
    ).toMatchObject({ error: true });
    expect(
      await call(recipient, 'handoff_progress', { ...tracking, action: 'assign', owner: 'sender' }),
    ).toMatchObject({ owner: sender.id });

    await fixtureData.owner.query(
      'UPDATE app.source_registry SET gitlab_acl_authorized=false WHERE id=$1',
      [provider],
    );
    const sourceRevoked = await call(recipient, 'handoff_inbox');
    expect(sourceRevoked).toMatchObject({
      handoffs: [expect.objectContaining({ id: sent.id, verified_reference: '[redacted]' })],
    });
    expect(JSON.stringify(sourceRevoked)).not.toContain(record);
    const requestAccess = { ...tracking, action: 'request_access', section: 3 };
    expect(await call(sender, 'handoff_progress', requestAccess)).toMatchObject({ error: true });
    expect(await call(recipient, 'handoff_progress', requestAccess)).toMatchObject({
      access_requests: [{ section: 3, state: 'requested' }],
    });
    expect(await call(sender, 'handoff_progress', tracking)).toMatchObject({
      access_requests: [{ section: 3, state: 'requested' }],
    });
    expect(
      await call(sender, 'handoff_progress', {
        ...tracking,
        action: 'close_access',
        section: 3,
        resolution: 'declined',
      }),
    ).toMatchObject({ access_requests: [{ section: 3, state: 'declined' }] });

    const reverse = randomUUID();
    await fixtureData.owner.query(
      `INSERT INTO app.direct_handoff_routes
        (id,organization_id,sender_id,recipient_id,source_project_id,destination_project_id,template_name,approved_request,update_environments)
        VALUES($1,$2,$3,$4,$5,$6,'Return route','Cross-project handoff',ARRAY['staging'])`,
      [reverse, fixtureData.org, recipient.id, sender.id, recipient.project, sender.project],
    );
    await fixtureData.owner.query('INSERT INTO app.direct_compose_routes VALUES($1)', [reverse]);
    const replyLink = await call(recipient, 'open_direct_compose', {
      template_id: reverse,
      reply_to: sent.id,
    });
    const replied = (
      await post(
        protectedPath,
        {
          link: new URL(replyLink.compose_url as string).hash.slice(1),
          note: 'The canary check is ready.',
        },
        cookie,
      )
    ).json();
    expect(await call(sender, 'handoff_inbox')).toMatchObject({
      handoffs: expect.arrayContaining([
        expect.objectContaining({ id: replied.id, reply_to: sent.id }),
      ]),
    });
    expect(
      await call(sender, 'handoff_progress', { action: 'view', handoff_id: replied.id }),
    ).toMatchObject({
      thread_id: sent.id,
      latest_message_id: replied.id,
      awaiting_reply_from: sender.id,
    });

    const update = { environment: 'staging', topic: 'configuration', state: 'ready' };
    expect(
      await call(sender, 'send_to_teammate', {
        recipient: 'Robin',
        delivery: 'status',
        request_id: randomUUID(),
        update,
      }),
    ).toMatchObject({ error: false, stage: 'requested' });

    const anotherRobin = await person('Robin Another', fixtureData.consumer);
    await fixtureData.owner.query(
      `INSERT INTO app.direct_handoff_routes
        (id,organization_id,sender_id,recipient_id,source_project_id,destination_project_id,template_name,approved_request,update_environments)
        VALUES($1,$2,$3,$4,$5,$6,'Second Robin','Coordination',ARRAY['pilot'])`,
      [
        randomUUID(),
        fixtureData.org,
        sender.id,
        anotherRobin.id,
        sender.project,
        anotherRobin.project,
      ],
    );
    expect(
      await call(sender, 'send_to_teammate', {
        recipient: 'Robin',
        delivery: 'status',
        request_id: randomUUID(),
        update,
      }),
    ).toMatchObject({ error: true, code: 'HANDOFF_RECIPIENT_AMBIGUOUS' });
    expect(
      await call(sender, 'send_to_teammate', {
        recipient: 'Robin Fixture',
        delivery: 'status',
        request_id: randomUUID(),
        update,
      }),
    ).toMatchObject({ error: false });

    const revoked = await call(sender, 'open_direct_compose', args);
    const unusedLink = new URL(revoked.compose_url as string).hash.slice(1);
    await fixtureData.owner.query('DELETE FROM app.direct_compose_routes WHERE route_id=$1', [
      route,
    ]);
    expect(
      (await post(protectedPath, { link: unusedLink, note: 'Disabled route' }, cookie)).statusCode,
    ).toBe(404);
  } finally {
    await admin.close();
    await fixtureData.owner.query(
      'DELETE FROM app.control_login_bindings WHERE login_role=session_user',
    );
  }
}, 90000);

test('onboarding carries an optional display name without using it to select an identity', async () => {
  await fixtureData.owner.query('INSERT INTO app.control_login_bindings VALUES(session_user,$1)', [
    fixtureData.org,
  ]);
  const ops = new ContextService({ ...fixtureData.db, query: fixtureData.owner.query });
  try {
    const proof = randomBytes(32).toString('base64url');
    const requested = await ops.requestAccess({
      username: 'onboarding.fixture',
      display_name: 'Fixture Teammate',
      proof,
    });
    expect(requested).not.toHaveProperty('display_name');
    expect(await ops.listAccessRequests()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: requested.id,
          username: 'onboarding.fixture',
          display_name: 'Fixture Teammate',
        }),
      ]),
    );
    await ops.decideAccess({
      id: requested.id,
      pairing_code: requested.pairing_code,
      credential: {
        name: 'Fixture credential',
        username: 'onboarding.fixture',
        project_ids: [fixtureData.project],
        display_name: 'Fixture Teammate',
      },
    });
    const bound = await ops.claimAccess({
      id: requested.id,
      proof,
      credential_hash: tokenDigest(randomUUID()),
    });
    expect(bound).toMatchObject({ state: 'claimed' });
    expect(
      (
        await fixtureData.owner.query(
          'SELECT display_name FROM app.operator_subject_profiles WHERE organization_id=$1 AND username=$2',
          [fixtureData.org, 'onboarding.fixture'],
        )
      ).rows,
    ).toEqual([{ display_name: 'Fixture Teammate' }]);
  } finally {
    await fixtureData.owner.query(
      'DELETE FROM app.control_login_bindings WHERE login_role=session_user',
    );
  }
});

test('in-chat handoff sends shared wording, replies in-thread, and holds unknown chat text without a browser', async () => {
  const sender = await person('Frontend Rehearsal', fixtureData.project);
  const recipient = await person('Robin Rehearsal', fixtureData.consumer);
  const outsider = await person('Uninvited Rehearsal', fixtureData.consumer);
  for (const [from, to] of [
    [sender, recipient],
    [recipient, sender],
  ] as const) {
    await fixtureData.owner.query(
      `INSERT INTO app.direct_handoff_routes
        (id,organization_id,sender_id,recipient_id,source_project_id,destination_project_id,template_name,approved_request,update_environments)
        VALUES($1,$2,$3,$4,$5,$6,'Rehearsal route','Review staging',ARRAY['staging'])`,
      [randomUUID(), fixtureData.org, from.id, to.id, from.project, to.project],
    );
  }
  const exact = 'Please check GET /v1/orders/41872 before the staging canary.';
  const protectedLine = 'customer_name: Synthetic Person';
  const source = await sharedGitLabRecord(sender, recipient, exact + '\n' + protectedLine);
  const response = await thread(
    'CHAT-76',
    [sender, recipient],
    ['The staging canary looks ready.'],
  );
  const requested = { recipient: 'Robin', delivery: 'message', request_id: randomUUID() };
  expect(await call(sender, 'send_to_teammate', requested)).toMatchObject({
    error: false,
    stage: 'needs_authorized_source',
  });
  expect(
    await call(sender, 'send_to_teammate', {
      ...requested,
      source: { id: randomUUID(), version: 1 },
    }),
  ).toMatchObject({ error: false, stage: 'needs_authorized_source' });
  expect(
    await call(sender, 'send_to_teammate', { ...requested, note: 'Unverified raw chat' }),
  ).toMatchObject({ error: true });
  expect(await call(recipient, 'handoff_inbox')).toMatchObject({ handoffs: [] });

  const send = { ...requested, source: { id: source.record, version: 1 } };
  if (process.env.RELORY_TEST_NATIVE_HANDOFFS === '1') {
    await rehearseClaudeMcpTool(origin + '/mcp', sender.token, {
      tool: 'send_to_teammate',
      input: send,
      expected: 'requested',
    });
  }
  const receipt = await call(sender, 'send_to_teammate', send);
  expect(receipt).toMatchObject({
    error: false,
    stage: 'requested',
    redactions: ['sensitive_content'],
    verified_sources: [{ id: source.record, version: 1 }],
  });
  expect(receipt).not.toHaveProperty('compose_url');
  expect(await call(sender, 'send_to_teammate', send)).toEqual(receipt);
  expect(await call(outsider, 'handoff_inbox')).toMatchObject({ handoffs: [] });
  const inbox = await call(recipient, 'handoff_inbox');
  expect(inbox).toMatchObject({
    handoffs: [expect.objectContaining({ id: receipt.id, request: exact + '\n[redacted]' })],
    recipient_action_policy: { requires_recipient_confirmation: true, grants_execution: false },
  });
  expect(JSON.stringify(inbox)).not.toContain(protectedLine);
  expect(
    await call(recipient, 'manage_handoff', {
      action: 'mark_seen',
      handoff_id: receipt.id,
      expected_version: receipt.version,
    }),
  ).toMatchObject({ error: false });
  expect(
    await call(sender, 'handoff_progress', {
      action: 'view',
      handoff_id: receipt.id,
    }),
  ).toMatchObject({ recipient_has_read: true });

  const reply = {
    recipient: 'Frontend Rehearsal',
    delivery: 'message',
    request_id: randomUUID(),
    reply_to: receipt.id,
    sections: [{ fact_id: response.factIds[0] }],
  };
  if (process.env.RELORY_TEST_NATIVE_HANDOFFS === '1') {
    await withCodexHandoffs('codex', origin + '/mcp', recipient.token, async (tool) => {
      expect(await tool('handoff_inbox', {})).toMatchObject({
        handoffs: [expect.objectContaining({ id: receipt.id, request: exact + '\n[redacted]' })],
      });
      expect(await tool('send_to_teammate', reply)).toMatchObject({ stage: 'requested' });
    });
  }
  const delivered = await call(recipient, 'send_to_teammate', reply);
  expect(delivered).toMatchObject({ error: false, stage: 'requested' });
  expect(await call(sender, 'handoff_inbox')).toMatchObject({
    handoffs: expect.arrayContaining([
      expect.objectContaining({
        id: delivered.id,
        reply_to: receipt.id,
        request: 'The staging canary looks ready.',
      }),
    ]),
  });
  await fixtureData.owner.query(
    'UPDATE app.source_registry SET gitlab_acl_authorized=false WHERE id=$1',
    [source.provider],
  );
  expect(await call(recipient, 'handoff_inbox')).toMatchObject({
    handoffs: expect.arrayContaining([
      expect.objectContaining({ id: receipt.id, request: '[redacted]' }),
    ]),
  });
  expect(
    await call(sender, 'send_to_teammate', { ...send, request_id: randomUUID() }),
  ).toMatchObject({ stage: 'needs_authorized_source' });
}, 90000);

test('shared workstreams route parallel Claude and Codex chats without widening access', async () => {
  const { owner, org, project, consumer } = fixtureData;
  const frontend = await person('Routing Frontend', project);
  const devops = await person('Routing DevOps', consumer);
  const devopsCodex = await access(devops.id, consumer);
  const outsider = await person('Routing Outsider', consumer);
  const routes = [randomUUID(), randomUUID()];
  for (const [sender, receiver, id] of [
    [frontend, devops, routes[0]!],
    [devops, frontend, routes[1]!],
  ] as const)
    await owner.query(
      `INSERT INTO app.direct_handoff_routes
       (id,organization_id,sender_id,recipient_id,source_project_id,destination_project_id,
        template_name,approved_request,update_environments)
       VALUES($1,$2,$3,$4,$5,$6,'Direct coordination','Coordination request',ARRAY['staging'])`,
      [id, org, sender.id, receiver.id, sender.project, receiver.project],
    );
  for (const [slug, name] of [
    ['portal', 'PORTAL'],
    ['examplepartner', 'ExamplePartner'],
  ])
    await owner.query(
      `WITH stream AS (
        INSERT INTO app.handoff_workstreams(organization_id,slug,label) VALUES($1,$2,$3) RETURNING id
       ) INSERT INTO app.handoff_workstream_routes SELECT stream.id,route.id
         FROM stream CROSS JOIN unnest($4::uuid[]) AS route(id)`,
      [org, slug, name, routes],
    );

  const nativePrompt = async (actor: Person, harness: string, id: string) => {
    const res = await http(actor, '/v1/context_hook', {
      event: 'prompt',
      harness,
      client_session_id: id,
      checkpoint_version: 4,
    });
    expect(res.status).toBe(200);
    return res.json();
  };
  const managedPrompt = (actor: Person, harness: string, id: string) =>
    call(actor, 'handoff_inbox', { view: 'pending', host_session: { harness, id } });
  for (const harness of ['claude', 'codex'] as const) {
    const response = await nativeHandoffPrompt(origin + '/mcp', devops.token, harness);
    expect(response.hookSpecificOutput?.additionalContext).toMatch(
      /use session_ref "[a-f0-9]{64}"/,
    );
    expect(response.systemMessage).toBeUndefined();
  }

  const claude = (await nativePrompt(devops, 'claude', 'devops-claude')).handoff_session_ref;
  const codex = (await managedPrompt(devopsCodex, 'codex', 'devops-codex')).session_ref;
  const sameProject = (await managedPrompt(devopsCodex, 'codex', 'devops-codex-second'))
    .session_ref;
  expect(claude).toMatch(/^[a-f0-9]{64}$/);
  expect(codex).toMatch(/^[a-f0-9]{64}$/);
  expect(sameProject).not.toEqual(codex);

  const focus = (actor: Person, ref: string, workstream: string) =>
    call(actor, 'handoff_focus', { session_ref: ref, workstream });
  expect(await focus(devops, claude, 'portal')).toMatchObject({ workstream: 'PORTAL' });
  expect(await focus(devopsCodex, codex, 'examplepartner')).toMatchObject({
    workstream: 'ExamplePartner',
  });
  expect(await focus(devopsCodex, claude, 'examplepartner')).toMatchObject({ error: true });

  const send = (workstream: string, request_id = randomUUID()) =>
    call(frontend, 'send_to_teammate', {
      recipient: 'Routing DevOps',
      workstream,
      delivery: 'status',
      request_id,
      update: { environment: 'staging', topic: 'configuration', state: 'needs_input' },
    });
  const nonce = randomUUID();
  const a = await send('portal', nonce);
  const b = await send('examplepartner');
  expect(a).toMatchObject({ stage: 'requested', workstream: 'PORTAL' });
  expect(b).toMatchObject({ stage: 'requested', workstream: 'ExamplePartner' });
  expect(await send('portal', nonce)).toMatchObject({ id: a.id });
  expect(await send('examplepartner', nonce)).toMatchObject({
    error: true,
    code: 'HANDOFF_CONFLICT',
  });

  const claudePickup = await nativePrompt(devops, 'claude', 'devops-claude');
  expect(claudePickup.systemMessage).toContain('PORTAL');
  expect(claudePickup.hookSpecificOutput.additionalContext).toContain('Read its scoped inbox');
  expect((await managedPrompt(devopsCodex, 'codex', 'devops-codex')).notice).toContain(
    'ExamplePartner',
  );
  expect(await managedPrompt(devopsCodex, 'codex', 'devops-codex-second')).toMatchObject({
    pending: false,
  });
  expect(await call(devops, 'handoff_inbox', { view: 'pending' })).toMatchObject({
    pending: false,
  });
  const inbox = (actor: Person, session_ref: string) =>
    call(actor, 'handoff_inbox', { session_ref });
  expect((await inbox(devops, claude)).handoffs.map((row: Json) => row.id)).toEqual([a.id]);
  expect((await inbox(devopsCodex, codex)).handoffs.map((row: Json) => row.id)).toEqual([b.id]);
  expect((await inbox(devops, codex)).handoffs).toEqual([]);
  expect(await call(outsider, 'handoff_inbox', { view: 'all' })).toMatchObject({ handoffs: [] });
  expect((await call(devops, 'handoff_inbox', { view: 'all' })).handoffs).toHaveLength(2);

  expect(await focus(devopsCodex, sameProject, 'portal')).toMatchObject({
    receives_workstream_notices: true,
  });
  expect((await nativePrompt(devops, 'claude', 'devops-claude')).systemMessage).toBeUndefined();
  expect((await inbox(devopsCodex, sameProject)).handoffs.map((row: Json) => row.id)).toEqual([
    a.id,
  ]);

  const general = await send('general');
  for (const [actor, ref] of [
    [devops, claude],
    [devopsCodex, codex],
  ] as const)
    expect((await inbox(actor, ref)).handoffs).toContainEqual(
      expect.objectContaining({ id: general.id, unread: true }),
    );
  expect(
    await call(devops, 'manage_handoff', {
      action: 'mark_seen',
      handoff_id: general.id,
      expected_version: general.version,
    }),
  ).toMatchObject({ error: false });
  expect((await inbox(devopsCodex, codex)).handoffs).toContainEqual(
    expect.objectContaining({ id: general.id, unread: false }),
  );

  const wording = 'The preview gateway contract is ready for staging.';
  const source = await sharedGitLabRecord(devops, frontend, wording);
  const reply = {
    recipient: 'Routing Frontend',
    delivery: 'message',
    request_id: randomUUID(),
    reply_to: a.id,
    source: { id: source.record, version: 1 },
  };
  expect(
    await call(devopsCodex, 'send_to_teammate', { ...reply, workstream: 'examplepartner' }),
  ).toMatchObject({ error: true, code: 'HANDOFF_CONFLICT' });
  expect(await call(devopsCodex, 'send_to_teammate', reply)).toMatchObject({
    stage: 'requested',
    workstream: 'PORTAL',
  });
  const frontendRef = (await managedPrompt(frontend, 'codex', 'frontend-codex')).session_ref;
  await focus(frontend, frontendRef, 'portal');
  expect(await managedPrompt(frontend, 'codex', 'frontend-codex')).toMatchObject({
    workstream: 'PORTAL',
    reply: true,
    pending: true,
  });
  expect((await inbox(frontend, frontendRef)).handoffs).toContainEqual(
    expect.objectContaining({
      request: wording,
      reply_to: a.id,
      workstream: 'PORTAL',
    }),
  );
  // Once only one workstream maps to this repo, a fresh chat can infer it.
  await owner.query(
    `DELETE FROM app.handoff_workstream_routes
     WHERE workstream_id=(SELECT id FROM app.handoff_workstreams WHERE organization_id=$1 AND slug='examplepartner')`,
    [org],
  );
  await focus(devops, claude, 'general');
  await focus(devopsCodex, sameProject, 'general');
  const inferred = await http(devops, '/v1/context_hook', {
    event: 'prompt',
    harness: 'claude',
    client_session_id: 'fresh-project-chat',
    checkpoint_version: 4,
    project: consumer,
    prompt: 'Check staging gateway readiness.',
  });
  expect(inferred.status).toBe(200);
  expect((await inferred.json()).systemMessage).toContain('PORTAL');
}, 20000);

test('approved team handoffs route to the full roster and preserve recipient access', async () => {
  const { owner, db, org, project, consumer } = fixtureData;
  const sender = await person('Team Fixture Frontend', project);
  const claude = await person('Team Fixture Claude', consumer);
  const codex = await person('Team Fixture Codex', consumer);
  const outsider = await person('Team Fixture Outsider', consumer);
  const routes = [randomUUID(), randomUUID()].sort();
  for (const [i, member] of [claude, codex].entries()) {
    await owner.query(
      `INSERT INTO app.direct_handoff_routes
       (id,organization_id,sender_id,recipient_id,source_project_id,destination_project_id,
        template_name,approved_request,update_environments)
       VALUES($1,$2,$3,$4,$5,$6,'Direct coordination','Roster coordination request',ARRAY['staging'])`,
      [routes[i], org, sender.id, member.id, project, consumer],
    );
  }
  for (const [slug, label] of [
    ['team-rollout', 'Team rollout'],
    ['team-support', 'Team support'],
  ])
    await owner.query(
      `WITH stream AS (
        INSERT INTO app.handoff_workstreams(organization_id,slug,label) VALUES($1,$2,$3) RETURNING id
       ) INSERT INTO app.handoff_workstream_routes SELECT stream.id,route.id
         FROM stream CROSS JOIN unnest($4::uuid[]) AS route(id)`,
      [org, slug, label, routes],
    );
  const create = 'SELECT app.set_handoff_team($1,$2,$3,$4,$5) AS id';
  const roster = [org, 'devops', 'DevOps', 'team-rollout', routes];
  expect((await owner.query(create, roster)).rows[0]?.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(
    (
      await owner.query(create, [
        org,
        'bad-team',
        'Bad team',
        'team-rollout',
        [...routes, randomUUID()],
      ])
    ).rows[0]?.id,
  ).toBeNull();
  await expect(db.query(create, roster)).rejects.toThrow();

  expect(await call(sender, 'handoff_inbox', { view: 'teams' })).toMatchObject({
    teams: [{ slug: 'devops', label: 'DevOps', default_workstream: 'team-rollout' }],
  });
  expect(await call(claude, 'handoff_inbox', { view: 'teams' })).toMatchObject({ teams: [] });

  const teamId = (
    await owner.query('SELECT id FROM app.handoff_teams WHERE organization_id=$1 AND slug=$2', [
      org,
      'devops',
    ])
  ).rows[0]?.id;
  const unauthorized = await person('Team Fixture Unclaimed', consumer);
  await owner.query(
    'UPDATE app.organization_credentials SET revoked_at=clock_timestamp() WHERE id=$1',
    [unauthorized.credential],
  );
  const assign = 'SELECT app.assign_handoff_team_member($1,$2) AS assigned';
  expect(await owner.query(assign, [teamId, unauthorized.id])).toMatchObject({
    rows: [{ assigned: false }],
  });
  expect(await owner.query(assign, [teamId, outsider.id])).toMatchObject({
    rows: [{ assigned: true }],
  });
  expect(await owner.query(assign, [teamId, outsider.id])).toMatchObject({
    rows: [{ assigned: true }],
  });
  await expect(db.query(assign, [teamId, sender.id])).rejects.toThrow();
  await expect(db.query('SELECT * FROM app.handoff_team_members')).rejects.toThrow();
  expect(await call(outsider, 'handoff_inbox', { view: 'teams' })).toMatchObject({ teams: [] });

  const update = {
    team: 'devops',
    delivery: 'status',
    request_id: randomUUID(),
    update: { environment: 'staging', topic: 'configuration', state: 'needs_input' },
  };
  expect(await call(outsider, 'send_to_teammate', update)).toMatchObject({ error: true });
  expect(
    await call(sender, 'send_to_teammate', { ...update, recipient: 'Team Fixture Claude' }),
  ).toMatchObject({ error: true, code: 'INVALID_INPUT' });

  const concurrent = await Promise.all([
    call(sender, 'send_to_teammate', update),
    call(sender, 'send_to_teammate', update),
  ]);
  expect(concurrent[0]).toMatchObject({
    stage: 'requested',
    team: 'DevOps',
    workstream: 'Team rollout',
    recipient_count: 2,
  });
  expect(concurrent[1]).toEqual(concurrent[0]);
  expect(
    await call(sender, 'send_to_teammate', { ...update, workstream: 'team-support' }),
  ).toMatchObject({ error: true, code: 'HANDOFF_CONFLICT' });

  for (const [actor, harness] of [
    [claude, 'claude'],
    [codex, 'codex'],
  ] as const) {
    const { session_ref } = await call(actor, 'handoff_inbox', {
      view: 'pending',
      host_session: { harness, id: 'roster-without-repo' },
    });
    expect(
      await call(actor, 'handoff_focus', { session_ref, workstream: 'team-rollout' }),
    ).toMatchObject({ receives_workstream_notices: true });
    expect(await call(actor, 'handoff_inbox', { view: 'pending', session_ref })).toMatchObject({
      pending: true,
      workstream: 'Team rollout',
    });
    const scoped = await call(actor, 'handoff_inbox', { session_ref });
    expect(scoped.handoffs).toHaveLength(1);
    expect(scoped.handoffs[0]).toMatchObject({ team: 'DevOps', workstream: 'Team rollout' });
  }

  const sharedPrivate = await sharedGitLabRecord(
    sender,
    claude,
    'The fixture maintenance window is Thursday at noon.',
  );
  const privateRequest = {
    team: 'devops',
    delivery: 'message',
    request_id: randomUUID(),
    source: { id: sharedPrivate.record, version: 1 },
  };
  expect(await call(sender, 'send_to_teammate', privateRequest)).toMatchObject({
    error: false,
    stage: 'needs_authorized_source',
  });
  // The authorized recipient is first in route order. The second failure rolls
  // back that first delivery, even though its ordinary private route is valid.
  for (const actor of [claude, codex]) {
    const inbox = await call(actor, 'handoff_inbox', { view: 'all' });
    expect(inbox.handoffs).toHaveLength(1);
    expect(JSON.stringify(inbox)).not.toContain('maintenance window');
  }

  const common = await thread(
    'TEAM-892',
    [sender, claude, codex],
    ['The team fixture can use two availability zones.'],
  );
  const session = await call(sender, 'handoff_inbox', {
    view: 'pending',
    host_session: { harness: 'claude', id: 'team-sender-workstream' },
  });
  await call(sender, 'handoff_focus', {
    session_ref: session.session_ref,
    workstream: 'team-support',
  });
  expect(
    await call(sender, 'send_to_teammate', {
      team: 'devops',
      delivery: 'message',
      request_id: randomUUID(),
      session_ref: session.session_ref,
      sections: [{ fact_id: common.factIds[0] }, { record_id: sharedPrivate.record, version: 1 }],
    }),
  ).toMatchObject({ recipient_count: 2, team: 'DevOps', workstream: 'Team support' });
  expect((await call(claude, 'handoff_inbox', { view: 'all' })).handoffs[0].request).toContain(
    'fixture maintenance window',
  );
  const limited = await call(codex, 'handoff_inbox', { view: 'all' });
  expect(limited.handoffs[0].request).toContain('two availability zones.');
  expect(limited.handoffs[0].request).toContain('[redacted]');
  expect(JSON.stringify(limited)).not.toContain('fixture maintenance window');

  await owner.query('UPDATE app.direct_handoff_routes SET disabled=true WHERE id=$1', [routes[1]]);
  expect(
    await call(sender, 'send_to_teammate', { ...update, request_id: randomUUID() }),
  ).toMatchObject({ error: true, code: 'HANDOFF_TEAM_ROUTE_UNAVAILABLE' });
  expect((await call(claude, 'handoff_inbox', { view: 'all' })).handoffs).toHaveLength(2);
  expect(await call(sender, 'send_to_teammate', update)).toEqual(concurrent[0]);
}, 20000);
