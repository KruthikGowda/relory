import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { fixture } from './helpers.js';
import {
  claudeHandoffConnection,
  nativeHandoffPrompt,
  withCodexHandoffs,
} from './direct-handoff-clients.js';
import { compareTicketModelPrompts, rehearseClaudeTicketTool } from './ticket-thread-model.js';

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
