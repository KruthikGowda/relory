import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { collectAdminSnapshot } from '../scripts/admin-snapshot.js';
import { ContextService } from '../packages/application/src/index.js';
import { buildAdminDashboard } from '../scripts/admin-dashboard-app.js';
import type { Database } from '../packages/storage/src/index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('opted-in GitHub and GitLab projects support immediate memories, independent review and scoped access', async () => {
  const f = await fixture();
  const host = '127.0.0.1:3735';
  const app = await buildApp({ db: f.db, publicUrl: 'http://' + host });
  const peer = randomUUID(),
    outsider = randomUUID();
  const repository = 'github.com/platform/widgets';
  const input = { repository, confirmed: true };
  const directory = await mkdtemp(join(tmpdir(), 'workspace-test-'));
  const operatorOrigin = 'http://127.0.0.1:3728';
  await f.owner.query('INSERT INTO app.control_login_bindings VALUES(session_user,$1)', [f.org]);
  const control: Database = {
    query: async (sql, params) => {
      await f.owner.query('BEGIN');
      try {
        await f.owner.query('SET LOCAL ROLE context_control');
        const res = await f.owner.query(sql, params);
        await f.owner.query('COMMIT');
        return res;
      } catch (error) {
        await f.owner.query('ROLLBACK');
        throw error;
      }
    },
    transaction: async () => {
      throw Error('unused');
    },
    close: async () => {},
  };
  const operator = await buildAdminDashboard({
    token: 'a'.repeat(43),
    origin: operatorOrigin,
    staticRoot: directory,
    snapshot: async () => ({}),
    control: {
      service: new ContextService(control),
      publicMcpUrl: 'https://pilot.example.test/mcp',
    },
  });
  const base = { host: '127.0.0.1:3728', origin: operatorOrigin };
  const url = '/admin/workspace-reviews';
  const createUser = async (subject: string, full = false) => {
    const token = newToken();
    await f.owner.query(
      'INSERT INTO app.subjects(id,organization_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [subject, f.org],
    );
    await f.owner.query('INSERT INTO app.organization_memberships VALUES($1,$2,$3,$4,false)', [
      f.org,
      subject,
      full ? 'maintainer' : 'contributor',
      full,
    ]);
    await f.owner.query(
      `INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at)
    VALUES($1,$2,$3,$4,ARRAY['context:read','context:explore','context:publish','work:write','context:review'],clock_timestamp()+interval '1 hour')`,
      [randomUUID(), f.org, subject, tokenDigest(token)],
    );
    return async (name: string, args: object = {}, native = false) => {
      if (name === 'context_hook') {
        const callback = await app.inject({
          method: 'POST',
          url: '/v1/context_hook',
          headers: { host, authorization: 'Bearer ' + token, 'x-relory-harness': 'claude' },
          payload: args,
        });
        expect(callback.statusCode).toBe(200);
        return callback.json();
      }
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          host,
          authorization: 'Bearer ' + token,
          accept: 'application/json, text/event-stream',
          ...(native ? { 'x-relory-checkpoint': '4', 'x-relory-tools': 'split' } : {}),
        },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: native
            ? { name: 'context_action', arguments: { operation: name, input: args } }
            : { name, arguments: args },
        },
      });
      expect(response.statusCode).toBe(200);
      return JSON.parse(response.json().result.content[0].text);
    };
  };
  try {
    const first = await createUser(f.subject);
    const second = await createUser(peer);
    const third = await createUser(outsider);
    const full = await createUser(randomUUID(), true);
    for (const invalid of [
      { repository },
      { repository, confirmed: false },
      { ...input, role: 'maintainer' },
      { ...input, repository: 'gitlab.example.test/../other' },
      { ...input, repository: 'https://gitlab.example.test/group/name' },
    ]) {
      expect(await first('ensure_workspace', invalid)).toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect((await first('list_projects')).projects).toHaveLength(3);
    const [opened, joined] = await Promise.all([
      first('ensure_workspace', input, true),
      second('ensure_workspace', { ...input, repository: repository.toUpperCase() }),
    ]);
    expect(opened).toMatchObject({
      status: 'ok',
      project: { name: repository },
      review_status: 'provisional',
    });
    expect(joined.project).toEqual(opened.project);
    const project = opened.project.id;
    const session = randomUUID();
    const native = await first('context_hook', {
      event: 'prompt',
      harness: 'claude',
      client_session_id: session,
      workspace: '/workspace/renamed-checkout',
      repository,
      workspace_confirmed: true,
      prompt: 'Review the component contract',
    });
    expect(native.status).toBe('ok');
    expect(JSON.parse(native.hookSpecificOutput.additionalContext).project_id).toBe(project);
    expect((await third('list_projects')).projects).toEqual([]);
    expect(
      (await f.owner.query('SELECT role FROM app.memberships WHERE project_id=$1', [project])).rows
        .map((row) => row.role)
        .sort(),
    ).toEqual(['contributor', 'contributor', 'maintainer']);
    const extra = await createUser(randomUUID());
    expect((await extra('list_projects')).projects).toEqual([]);
    const gitlab = await first('ensure_workspace', {
      ...input,
      repository: 'gitlab.example.test/platform/widgets',
    });
    expect(gitlab.project.id).not.toEqual(project);
    await f.owner.query(
      "UPDATE app.projects SET workspace_created_at=now()-interval '31 days' WHERE id=$1",
      [project],
    );
    expect(await first('ensure_workspace', input)).toMatchObject({
      review_status: 'overdue',
      writable: true,
    });
    const note = {
      project,
      idempotency_key: randomUUID(),
      title: 'Widget story',
      kind: 'observation',
      content: 'Widget examples use the compact variant.',
      paths: [],
    };
    const saved = await first('propose_context', note);
    expect(saved.status).toBe('ok');
    expect((await first('propose_context', note)).id).toBe(saved.id);
    expect(await second('read_context', { project, id: saved.id })).toMatchObject({
      content: note.content,
    });
    expect(await third('read_context', { project, id: saved.id })).toMatchObject({
      code: 'FORBIDDEN',
    });
    const snapshot = await collectAdminSnapshot(f.owner, f.org);
    expect(snapshot.records).toContainEqual(
      expect.objectContaining({ id: saved.id, title: note.title, readable: true }),
    );
    expect(JSON.stringify(snapshot)).not.toContain(note.content);
    expect(await full('read_context', { project, id: saved.id })).toMatchObject({
      title: note.title,
      content: note.content,
    });
    const read = { project_id: project, record_id: saved.id };
    const detail = (h: Record<string, string>, payload: object = read) =>
      operator.inject({ method: 'POST', url: '/admin/record', headers: h, payload });
    expect((await detail(base)).statusCode).toBe(401);
    await expect(
      f.db.query('SELECT app.control_read_memory($1,$2)', [project, saved.id]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      f.db.query("SELECT app.control_review_workspace($1,'approve')", [project]),
    ).rejects.toMatchObject({ code: '42501' });
    expect((await operator.inject({ method: 'GET', url, headers: base })).statusCode).toBe(401);
    const login = await operator.inject({
      method: 'POST',
      url: '/admin/login',
      headers: base,
      payload: { token: 'a'.repeat(43) },
    });
    const headers = { ...base, cookie: String(login.headers['set-cookie']).split(';')[0]! };
    const openedMemory = await detail(headers);
    expect(openedMemory.statusCode).toBe(200);
    expect(openedMemory.headers['cache-control']).toBe('no-store');
    expect(openedMemory.json()).toMatchObject({
      status: 'ok',
      record: {
        id: saved.id,
        project_id: project,
        title: note.title,
        content: note.content,
        version: 1,
      },
    });
    expect((await detail(headers, { ...read, project_id: f.foreign })).statusCode).toBe(404);
    expect((await detail(headers, { ...read, organization_id: f.otherOrg })).statusCode).toBe(400);
    await f.owner.query('UPDATE app.records SET restricted=true WHERE id=$1', [saved.id]);
    expect((await detail(headers)).statusCode).toBe(404);
    expect(JSON.stringify(await collectAdminSnapshot(f.owner, f.org))).not.toContain(note.title);
    await f.owner.query('UPDATE app.records SET restricted=false WHERE id=$1', [saved.id]);
    await f.owner.query('INSERT INTO app.dependencies VALUES($1,$2,$3)', [
      f.org,
      f.project,
      project,
    ]);
    await f.owner.query('INSERT INTO app.project_exploration_limits VALUES($1,$2,0,0,1)', [
      f.org,
      f.project,
    ]);
    expect(
      await full('review_context', {
        project,
        id: saved.id,
        expected_version: saved.version,
        state: 'accepted',
      }),
    ).toMatchObject({ status: 'ok' });
    const discover = () => first('explore_context', { project: f.project, project_id: project });
    const hopRead = () =>
      first('read_context', {
        project: f.project,
        id: saved.id,
        discovery_scope: 'authorized_projects',
      });
    expect((await discover()).results).toContainEqual(
      expect.objectContaining({ id: saved.id, title: note.title }),
    );
    expect(await hopRead()).toMatchObject({ content: note.content });
    await f.owner.query(
      'UPDATE app.project_exploration_limits SET maintainer_hops=0 WHERE project_id=$1',
      [f.project],
    );
    expect((await discover()).results).toEqual([]);
    expect((await hopRead()).status).toBe('error');
    const review = async (id: string, decision: string) =>
      operator.inject({ method: 'POST', url, headers, payload: { project_id: id, decision } });
    const list = (await operator.inject({ method: 'GET', url, headers })).json().projects;
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ repository, status: 'overdue', decided_at: null });
    expect((await collectAdminSnapshot(f.owner, f.org)).review_counts).toMatchObject({
      projects: 2,
      overdue: 1,
      access: 0,
    });
    const history = async () =>
      (await operator.inject({ method: 'GET', url, headers })).json().projects as {
        id: string;
        status: string;
        decided_at: string | null;
      }[];
    expect(JSON.stringify(list)).not.toContain(note.title);
    expect((await review(f.foreign, 'approve')).statusCode).toBe(409);
    expect((await review(project, 'approve')).statusCode).toBe(200);
    const firstDecision = (await history()).find((item) => item.id === project)!.decided_at!;
    expect(Number.isFinite(Date.parse(firstDecision))).toBe(true);
    expect((await review(project, 'approve')).statusCode).toBe(200);
    expect((await review(project, 'decline')).statusCode).toBe(409);
    expect((await first('ensure_workspace', input)).review_status).toEqual('approved');
    expect((await third('list_projects')).projects).toEqual([]);
    expect((await review(gitlab.project.id, 'decline')).statusCode).toBe(200);
    const decided = await history();
    expect(decided).toContainEqual(
      expect.objectContaining({ id: project, status: 'approved', decided_at: firstDecision }),
    );
    expect(decided).toContainEqual(
      expect.objectContaining({
        id: gitlab.project.id,
        status: 'declined',
        decided_at: expect.any(String),
      }),
    );
    expect((await collectAdminSnapshot(f.owner, f.org)).review_counts).toMatchObject({
      projects: 0,
      overdue: 0,
    });
    expect(
      await first('ensure_workspace', {
        ...input,
        repository: 'gitlab.example.test/platform/widgets',
      }),
    ).toMatchObject({ code: 'FORBIDDEN' });
    expect(await first('propose_context', { ...note, project: gitlab.project.id })).toMatchObject({
      code: 'FORBIDDEN',
    });
    // The operator did not have to pre-enroll the recipient in the source project.
    await f.owner.query("INSERT INTO app.memberships VALUES($1,$2,$3,'contributor')", [
      f.org,
      f.consumer,
      outsider,
    ]);
    const route = randomUUID();
    await f.owner.query(
      `INSERT INTO app.direct_handoff_routes(id,organization_id,sender_id,recipient_id,source_project_id,destination_project_id,template_name,approved_request)
    VALUES($1,$2,$3,$4,$5,$6,'Widget rollout','Check the widget rollout.')`,
      [route, f.org, f.subject, outsider, project, f.consumer],
    );
    const senderCredential = (
      await f.owner.query('SELECT id FROM app.organization_credentials WHERE subject_id=$1', [
        f.subject,
      ])
    ).rows[0]!.id;
    const nonce = randomUUID();
    const send = async (requestId: string) =>
      (
        await f.db.query('SELECT app.direct_handoff_send($1,$2,$3) AS delivery', [
          senderCredential,
          route,
          requestId,
        ])
      ).rows[0]!.delivery as { id: string };
    const msg = await send(nonce);
    expect(msg.id).toBeTruthy();
    const grants = async () =>
      (await operator.inject({ method: 'GET', url: '/admin/handoff-access', headers })).json()
        .grants;
    const [grant] = await grants();
    expect(grant).toMatchObject({
      project_id: project,
      subject_id: outsider,
      sender_id: f.subject,
      access: 'reader',
      status: 'active',
    });
    expect(Date.parse(grant.expires_at) - Date.parse(grant.created_at)).toBe(30 * 86400000);
    expect((await third('list_projects')).projects).toContainEqual(opened.project);
    const readShared = () => third('read_context', { project, id: saved.id });
    expect(await readShared()).toMatchObject({ content: note.content });
    const writeShared = () => third('propose_context', { ...note, idempotency_key: randomUUID() });
    expect((await writeShared()).status).toBe('error');
    expect(await send(nonce)).toEqual(msg);
    expect(await grants()).toEqual([grant]);
    const adjust = async (access: string, days?: number) =>
      operator.inject({
        method: 'POST',
        url: '/admin/handoff-access',
        headers,
        payload: { id: grant.id, access, days },
      });
    expect((await adjust('contributor', 3)).statusCode).toBe(200);
    expect((await writeShared()).status).toBe('ok');
    expect((await adjust('reader', 1)).statusCode).toBe(200);
    expect((await writeShared()).status).toBe('error');
    await f.owner.query(
      "UPDATE app.handoff_access SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [grant.id],
    );
    expect((await readShared()).status).toBe('error');
    expect(await send(nonce)).toEqual(msg);
    expect((await grants())[0].status).toBe('expired');
    expect((await adjust('reader', 2)).statusCode).toBe(200);
    expect((await readShared()).status).toBe('ok');
    const boundSession = (
      await f.owner.query('SELECT id FROM app.sessions WHERE project_id=$1 AND subject_id=$2', [
        project,
        outsider,
      ])
    ).rows[0]!.id as string;
    const stillLive = () =>
      f.db.transaction(
        {
          organizationId: f.org,
          projectId: project,
          subjectId: outsider,
          sessionId: boundSession,
          scopes: ['context:read'],
          sourcePublisher: false,
        },
        async (sql) =>
          (await sql.query("SELECT app.live_session('context:read') AS live")).rows[0]!.live,
      );
    expect(await stillLive()).toBe(true);
    expect((await adjust('blocked')).statusCode).toBe(200);
    expect(await stillLive()).toBe(false);
    expect((await send(randomUUID())).id).toBeTruthy();
    expect((await readShared()).status).toBe('error');
    expect((await third('ensure_workspace', input)).status).toBe('error');
    expect((await grants())[0].status).toBe('blocked');
    expect((await second('read_context', { project, id: saved.id })).content).toBe(note.content);
    await expect(
      f.db.query("SELECT app.control_set_handoff_access($1,'reader',1)", [grant.id]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      f.db.query('SELECT app.grant_handoff_access($1,$2)', [msg.id, project]),
    ).rejects.toMatchObject({ code: '42501' });
    await f.owner.query('DELETE FROM app.memberships WHERE project_id=$1 AND subject_id=$2', [
      project,
      f.subject,
    ]);
    expect(await first('ensure_workspace', input)).toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (
        await f.owner.query('SELECT id FROM app.projects WHERE workspace_repository=$1', [
          repository,
        ])
      ).rows,
    ).toEqual([{ id: project }]);
  } finally {
    await operator.close();
    await rm(directory, { recursive: true, force: true });
    await app.close();
    await f.db.close();
  }
});
