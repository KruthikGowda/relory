import { expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { ContextService } from '../packages/application/src/index.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { fixture } from './helpers.js';
import { rehearseClaudeMcpTool } from './ticket-thread-model.js';
import { withCodexHandoffs } from './direct-handoff-clients.js';

test('routine messages deliver directly; only exact independent consent applies fixture changes', async () => {
  const f = await fixture();
  const recipient = randomUUID();
  const approver = randomUUID();
  const route = randomUUID();
  const fixedRoute = randomUUID();
  const cases = [
    'fixture_file',
    'fixture_staging',
    'fixture_code',
    'fixture_logs',
    'fixture_infra',
  ];
  const ids = cases.map(() => randomUUID());
  const [file, staging, code, logs, infra] = ids as [string, string, string, string, string];
  const adminLogin = 'action_approver_' + randomUUID().replaceAll('-', '');
  const selfLogin = 'action_sender_' + randomUUID().replaceAll('-', '');
  const senderToken = newToken();
  const recipientToken = newToken();
  const outsiderToken = newToken();
  const senderCredential = randomUUID();
  let api: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    for (const actor of [recipient, approver]) {
      await f.owner.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
        actor,
        f.org,
      ]);
      await f.owner.query("INSERT INTO app.memberships VALUES($1,$2,$3,'maintainer')", [
        f.org,
        f.consumer,
        actor,
      ]);
    }
    for (const [actor, org, token, credential] of [
      [f.subject, f.org, senderToken, senderCredential],
      [recipient, f.org, recipientToken, randomUUID()],
      [f.otherSubject, f.otherOrg, outsiderToken, randomUUID()],
    ] as const) {
      await f.owner.query(
        "INSERT INTO app.organization_memberships VALUES($1,$2,'maintainer',false,false)",
        [org, actor],
      );
      await f.owner.query(
        "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,ARRAY['context:read','work:write'],clock_timestamp()+interval '1 hour')",
        [credential, org, actor, tokenDigest(token)],
      );
    }
    await f.owner.query(
      "INSERT INTO app.organization_memberships VALUES($1,$2,'maintainer',false,false)",
      [f.org, approver],
    );
    await f.owner.query(
      "INSERT INTO app.direct_handoff_routes(id,organization_id,sender_id,recipient_id,source_project_id,destination_project_id,template_name,approved_request,update_environments) VALUES($1,$2,$3,$4,$5,$6,'Fixture coordination','Review staging readiness.',ARRAY['staging']),($7,$2,$3,$4,$5,$6,'Fixed acknowledgement','Acknowledge this fixture.','{}')",
      [route, f.org, f.subject, recipient, f.project, f.consumer, fixedRoute],
    );
    for (const [index, kind] of cases.entries()) {
      const resource = ids[index];
      await f.owner.query(
        'INSERT INTO app.handoff_action_resources(id,organization_id,project_id,kind,label,value) VALUES($1,$2,$3,$4,$5,$6)',
        [
          resource,
          f.org,
          f.consumer,
          kind,
          'Synthetic ' + kind,
          kind === 'fixture_staging' ? 'disabled' : 'Original ' + kind,
        ],
      );
      await f.owner.query('INSERT INTO app.handoff_action_acl VALUES($1,$2,false,true,true)', [
        resource,
        recipient,
      ]);
      await f.owner.query('INSERT INTO app.handoff_action_acl VALUES($1,$2,$3,false,false)', [
        resource,
        f.subject,
        index < 2,
      ]);
    }
    for (const [login, subject] of [
      [adminLogin, approver],
      [selfLogin, f.subject],
    ]) {
      await f.owner.query('CREATE ROLE ' + login);
      await f.owner.query('GRANT USAGE ON SCHEMA app TO ' + login);
      await f.owner.query(
        'GRANT EXECUTE ON FUNCTION app.review_handoff_action(uuid,text) TO ' + login,
      );
      for (const resource of [file, staging])
        await f.owner.query('INSERT INTO app.handoff_action_approvers VALUES($1,$2,$3)', [
          login,
          resource,
          subject,
        ]);
    }
    const review = async (login: string, input: object) => {
      await f.owner.query('BEGIN');
      try {
        await f.owner.query('SET LOCAL SESSION AUTHORIZATION ' + login);
        const result = await new ContextService({
          ...f.db,
          query: f.owner.query,
        }).reviewHandoffAction(input);
        await f.owner.query('COMMIT');
        return result;
      } catch (e) {
        await f.owner.query('ROLLBACK');
        throw e;
      } finally {
        await f.owner.query('RESET SESSION AUTHORIZATION');
      }
    };
    const socket = createServer();
    await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('Loopback port required');
    const { port } = address;
    await new Promise<void>((resolve, reject) =>
      socket.close((error) => (error ? reject(error) : resolve())),
    );
    const origin = 'http://127.0.0.1:' + port;
    api = await buildApp({ db: f.db, publicUrl: origin, logger: false });
    await api.listen({ host: '127.0.0.1', port });
    const endpoint = origin + '/mcp';
    const invoke = async (token: string, name: string, args: object) => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      expect(response.status).toBe(200);
      const { result } = await response.json();
      return { error: result.isError === true, ...JSON.parse(result.content[0].text) };
    };
    const send = {
      action: 'send_routine',
      template_id: route,
      request_id: randomUUID(),
      routine_topics: ['routing', 'sign_up'],
    };
    expect(
      await invoke(senderToken, 'manage_handoff', { ...send, note: 'Arbitrary private source' }),
    ).toMatchObject({ error: true, code: 'INVALID_INPUT' });
    expect(
      await invoke(senderToken, 'manage_handoff', { ...send, template_id: fixedRoute }),
    ).toMatchObject({ error: true, code: 'NOT_FOUND' });
    const delivered = await invoke(senderToken, 'manage_handoff', send);
    expect(delivered).toMatchObject({ error: false, stage: 'requested' });
    expect(await invoke(senderToken, 'manage_handoff', send)).toEqual(delivered);
    expect(await invoke(recipientToken, 'handoff_inbox', {})).toMatchObject({
      recipient_action_policy: { requires_recipient_confirmation: true, grants_execution: false },
      handoffs: expect.arrayContaining([
        expect.objectContaining({
          id: delivered.id,
          request: 'Could you help check routing, sign-up and reply with your findings?',
        }),
      ]),
    });
    expect(
      (await f.owner.query('SELECT count(*)::integer AS count FROM app.direct_handoff_drafts'))
        .rows[0]?.count,
    ).toBe(0);

    const flaggedInput = {
      ...send,
      request_id: randomUUID(),
      routine_topics: ['destructive_change', 'data_access'],
      agent_declined: true,
    };
    const flagged = await invoke(senderToken, 'manage_handoff', flaggedInput);
    expect(flagged).toMatchObject({
      error: false,
      stage: 'requested',
      request_flags: [
        'sensitive_details_withheld',
        'change_requires_confirmation',
        'destructive_change',
        'agent_declined',
      ],
    });
    expect(await invoke(senderToken, 'manage_handoff', flaggedInput)).toEqual(flagged);
    expect(
      await invoke(senderToken, 'manage_handoff', { ...flaggedInput, agent_declined: false }),
    ).toMatchObject({ error: true, code: 'HANDOFF_CONFLICT' });
    const decline = {
      action: 'flag_request',
      handoff_id: flagged.id,
      flag_reason: 'recipient_declined',
    };
    for (const token of [senderToken, outsiderToken]) {
      expect(await invoke(token, 'manage_handoff', decline)).toMatchObject({ error: true });
    }
    const receipt = await invoke(recipientToken, 'manage_handoff', decline);
    expect(receipt).toMatchObject({
      error: false,
      stage: 'requested',
      recipient_flags: ['recipient_declined'],
    });
    expect(await invoke(recipientToken, 'manage_handoff', decline)).toEqual(receipt);
    for (const token of [senderToken, recipientToken]) {
      expect(await invoke(token, 'handoff_inbox', {})).toMatchObject({
        handoffs: expect.arrayContaining([
          expect.objectContaining({
            id: flagged.id,
            request:
              'Could you help check the proposed destructive change, the data access request and reply with your findings?',
            request_flags: flagged.request_flags,
            recipient_flags: ['recipient_declined'],
          }),
        ]),
      });
    }
    expect((await invoke(outsiderToken, 'handoff_inbox', {})).error).toBe(true);

    for (const resource of [code, logs, infra]) {
      const input = { handoff_id: delivered.id, resource_id: resource };
      expect(await invoke(senderToken, 'read_handoff_action_resource', input)).toMatchObject({
        error: true,
        code: 'NOT_FOUND',
      });
      expect(await invoke(recipientToken, 'read_handoff_action_resource', input)).toMatchObject({
        error: true,
        code: 'NOT_FOUND',
      });
      await f.owner.query(
        'UPDATE app.handoff_action_acl SET may_read=true WHERE resource_id=$1 AND subject_id=$2',
        [resource, f.subject],
      );
      expect(await invoke(recipientToken, 'read_handoff_action_resource', input)).toMatchObject({
        error: false,
        value: expect.stringMatching(/^Original fixture_/),
      });
      expect(await invoke(outsiderToken, 'read_handoff_action_resource', input)).toMatchObject({
        error: true,
      });
      await f.owner.query(
        'UPDATE app.handoff_action_acl SET may_read=false WHERE resource_id=$1 AND subject_id=$2',
        [resource, f.subject],
      );
      expect(await invoke(recipientToken, 'read_handoff_action_resource', input)).toMatchObject({
        error: true,
        code: 'NOT_FOUND',
      });
    }
    const propose = {
      handoff_id: delivered.id,
      resource_id: file,
      request_id: randomUUID(),
      value: 'Updated test fixture',
    };
    if (process.env.RELORY_TEST_NATIVE_HANDOFFS === '1') {
      await rehearseClaudeMcpTool(endpoint, senderToken, {
        tool: 'propose_handoff_action',
        input: propose,
        expected: 'pending_approval',
      });
      await withCodexHandoffs('codex', endpoint, senderToken, async (call) => {
        expect(await call('propose_handoff_action', propose)).toMatchObject({
          stage: 'pending_approval',
        });
      });
    }
    const pending = await invoke(senderToken, 'propose_handoff_action', propose);
    expect(pending).toMatchObject({ error: false, stage: 'pending_approval' });
    expect(await invoke(recipientToken, 'propose_handoff_action', propose)).toMatchObject({
      error: true,
    });
    expect(
      await invoke(senderToken, 'propose_handoff_action', {
        ...propose,
        value: 'Changed by sender',
      }),
    ).toMatchObject({ error: true, code: 'ACTION_CONFLICT' });
    const state = async (id: string) =>
      (
        await f.owner.query('SELECT value,revision FROM app.handoff_action_resources WHERE id=$1', [
          id,
        ])
      ).rows[0];
    expect(await state(file)).toMatchObject({ value: 'Original fixture_file' });
    await expect(
      f.db.query('SELECT app.review_handoff_action($1,$2)', [pending.id, pending.digest]),
    ).rejects.toMatchObject({ code: '42501' });
    expect(
      await invoke(recipientToken, 'review_handoff_action', {
        id: pending.id,
        digest: pending.digest,
      }),
    ).toMatchObject({ error: true });
    expect(await state(file)).toMatchObject({ value: 'Original fixture_file' });
    // The embedded backend does not restore session_user after SET SESSION
    // AUTHORIZATION. Exercise the independent reviewer identity on PostgreSQL.
    if (!process.env.TEST_POSTGRES_URL) return;
    const check = await review(adminLogin, { id: pending.id });
    expect(check).toMatchObject({
      resource_id: file,
      value: propose.value,
      digest: pending.digest,
      project_id: f.consumer,
    });
    expect(await state(file)).toMatchObject({ value: 'Original fixture_file' });
    await expect(
      review(selfLogin, { id: pending.id, digest: pending.digest }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      review(adminLogin, { id: pending.id, digest: '0'.repeat(64) }),
    ).rejects.toMatchObject({ code: 'ACTION_CONFLICT' });
    expect(await review(adminLogin, { id: pending.id, digest: pending.digest })).toMatchObject({
      stage: 'applied',
      revision: 1,
    });
    expect(await state(file)).toMatchObject({ value: propose.value });
    await expect(
      review(adminLogin, { id: pending.id, digest: pending.digest }),
    ).rejects.toMatchObject({ code: 'ACTION_CONFLICT' });
    const change = { ...propose, resource_id: staging, request_id: randomUUID(), value: 'enabled' };
    const stale = await invoke(senderToken, 'propose_handoff_action', change);
    expect(stale.stage).toBe('pending_approval');
    await f.owner.query(
      'UPDATE app.handoff_action_requests SET expires_at=clock_timestamp() WHERE id=$1',
      [stale.id],
    );
    await expect(review(adminLogin, { id: stale.id, digest: stale.digest })).rejects.toMatchObject({
      code: 'ACTION_CONFLICT',
    });
    const revoked = await invoke(senderToken, 'propose_handoff_action', {
      ...change,
      request_id: randomUUID(),
    });
    await f.owner.query(
      'UPDATE app.handoff_action_acl SET may_execute=false WHERE resource_id=$1 AND subject_id=$2',
      [staging, recipient],
    );
    await expect(
      review(adminLogin, { id: revoked.id, digest: revoked.digest }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await state(staging)).toMatchObject({ value: 'disabled' });
  } finally {
    await api?.close();
    await f.db.close();
  }
}, 90000);
