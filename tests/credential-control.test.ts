import { randomUUID, randomBytes } from 'node:crypto';
import { test, expect } from 'vitest';
import { fixture } from './helpers.js';
import { ContextService } from '../packages/application/src/index.js';
import type { Database } from '../packages/storage/src/index.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
test('dedicated organization-bound control role issues/revokes named tokens without giving agents admin grants', async () => {
  const f = await fixture();
  try {
    const login = (await f.owner.query('SELECT session_user AS name')).rows[0]?.name;
    await f.owner.query('INSERT INTO app.control_login_bindings VALUES($1,$2)', [login, f.org]);
    const db: Database = {
      query: async (sql, params) => {
        await f.owner.query('BEGIN');
        try {
          await f.owner.query('SET LOCAL ROLE context_control');
          const r = await f.owner.query(sql, params);
          await f.owner.query('COMMIT');
          return r;
        } catch (e) {
          await f.owner.query('ROLLBACK');
          throw e;
        }
      },
      transaction: async () => {
        throw Error('Not used');
      },
      close: async () => {},
    };
    const control = new ContextService(db);
    expect(await control.credentialControlOrganization()).toBe(f.org);
    await expect(db.query('SELECT * FROM app.organization_credentials')).rejects.toThrow();
    const created = await control.issueCredential(
      { name: 'Named test device', username: 'fixture-user', days: 30, role: 'contributor' },
      'https://pilot.example.test/mcp',
    );
    expect(created.token).toMatch(/^ctx_/);
    expect(created).toMatchObject({ name: 'Named test device', credential_type: 'organization' });
    const api = new ContextService(f.db);
    const p = await api.authenticateOrganization(`Bearer ${created.token}`);
    expect(p.organizationId).toBe(f.org);
    const list = await control.listCredentials();
    expect(list.credentials).toContainEqual(
      expect.objectContaining({ id: created.credential_id, renew_until: null }),
    );
    expect(JSON.stringify(list)).not.toContain(String(created.token));
    expect(JSON.stringify(list)).not.toContain('token_hash');
    const outsider = await control
      .issueCredential(
        {
          name: 'Other',
          subject_id: (
            await f.owner.query('SELECT id FROM app.subjects WHERE organization_id=$1 LIMIT 1', [
              f.otherOrg,
            ])
          ).rows[0]?.id,
          days: 30,
        },
        'https://pilot.example.test/mcp',
      )
      .catch((e) => e);
    expect(outsider).toHaveProperty('code', 'FORBIDDEN');
    const endpoint = 'https://pilot.example.test/mcp';
    const enrollment = await control.createEnrollment({
      name: 'Enrollment device',
      username: 'enrolled-fixture',
      project_ids: [f.project],
    });
    expect(enrollment).not.toHaveProperty('token');
    await expect(
      control.redeemEnrollment({ invite: enrollment.invite, project_ids: [f.foreign] }, endpoint),
    ).rejects.toHaveProperty('name', 'ZodError');
    const contenders = await Promise.allSettled([
      control.redeemEnrollment({ invite: enrollment.invite }, endpoint),
      control.redeemEnrollment({ invite: enrollment.invite }, endpoint),
    ]);
    expect(contenders[0]?.status).toBe('fulfilled');
    expect(contenders[1]).toMatchObject({
      status: 'rejected',
      reason: { code: 'UNAUTHENTICATED' },
    });
    if (contenders[0]?.status !== 'fulfilled') throw Error('Enrollment failed');
    const enrolledCredential = contenders[0].value;
    const enrolled = await api.authenticateOrganization(`Bearer ${enrolledCredential.token}`);
    for (const family of ['claude', 'codex', 'gemini', 'pi', 'opencode'])
      await api.recordOrganizationActivity(enrolled, 'mcp.initialize', family, 'ok');
    expect((await control.listCredentials()).credentials).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: enrolledCredential.credential_id,
          connections: expect.arrayContaining(
            ['claude', 'codex', 'gemini', 'pi', 'opencode'].map((client_family) =>
              expect.objectContaining({ client_family, calls: 1 }),
            ),
          ),
        }),
      ]),
    );
    expect(
      (
        await f.owner.query('SELECT project_id FROM app.memberships WHERE subject_id=$1', [
          enrolled.subjectId,
        ])
      ).rows,
    ).toEqual([{ project_id: f.project }]);
    await expect(
      control.redeemEnrollment({ invite: enrollment.invite }, endpoint),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const invalid = await control.createEnrollment({
      name: 'Invalid enrollment',
      username: 'cross-org-fixture',
      project_ids: [f.foreign],
    });
    await expect(
      control.redeemEnrollment({ invite: invalid.invite }, endpoint),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const [username, project_ids] of [
      ['foreign-project', [f.project, f.foreign]],
      ['unknown-project', [randomUUID()]],
    ] as const) {
      await expect(
        control.issueCredential({ name: 'Rejected scope', username, project_ids }, endpoint),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(
      control.issueCredential(
        {
          name: 'Duplicate scope',
          username: 'duplicate-project',
          project_ids: [f.project, f.project],
        },
        endpoint,
      ),
    ).rejects.toHaveProperty('name', 'ZodError');
    const scoped = await control.issueCredential(
      { name: 'Scoped device', username: 'scoped-fixture', project_ids: [f.project] },
      endpoint,
    );
    await expect(
      control.issueCredential(
        { name: 'Scope change', subject_id: scoped.subject_id, project_ids: [f.consumer] },
        endpoint,
      ),
    ).rejects.toHaveProperty('name', 'ZodError');
    const additional = await control.issueCredential(
      { name: 'Second device', subject_id: scoped.subject_id, role: 'maintainer' },
      endpoint,
    );
    const future = randomUUID();
    await f.owner.query('INSERT INTO app.projects(id,organization_id,name) VALUES($1,$2,$3)', [
      future,
      f.org,
      'Future project',
    ]);
    for (const credential of [scoped, additional]) {
      const p = await api.authenticateOrganization(`Bearer ${credential.token}`);
      expect(p.subjectId).toBe(scoped.subject_id);
      expect(
        (
          await f.owner.query('SELECT project_id,role FROM app.memberships WHERE subject_id=$1', [
            p.subjectId,
          ])
        ).rows,
      ).toEqual([{ project_id: f.project, role: 'contributor' }]);
      expect(
        (
          await f.owner.query(
            'SELECT include_future_projects FROM app.organization_memberships WHERE subject_id=$1',
            [p.subjectId],
          )
        ).rows,
      ).toEqual([{ include_future_projects: false }]);
    }
    expect(
      (
        await f.owner.query('SELECT 1 FROM app.memberships WHERE subject_id=$1 AND project_id=$2', [
          created.subject_id,
          future,
        ])
      ).rows,
    ).toHaveLength(1);
    await f.owner.query(
      'UPDATE app.organization_memberships SET disabled=true WHERE subject_id=$1',
      [scoped.subject_id],
    );
    await expect(
      control.issueCredential(
        { name: 'Disabled membership', subject_id: scoped.subject_id },
        endpoint,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (
        await f.owner.query(
          "SELECT username FROM app.operator_subject_profiles WHERE username LIKE '%-project'",
        )
      ).rows,
    ).toEqual([]);
    const agent = await f.session();
    const principal = await api.authenticate(`Bearer ${agent.token}`, agent.projectId);
    await expect(
      f.db.transaction(principal, (sql) => sql.query('SELECT app.control_credentials()')),
    ).rejects.toThrow();
    await control.revokeCredential(created.credential_id);
    await expect(api.authenticateOrganization(`Bearer ${created.token}`)).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    expect(
      (await f.owner.query('SELECT count(*)::int AS n FROM app.credential_control_events')).rows[0]
        ?.n,
    ).toBe(5);
    await expect(
      control.issueCredential(
        { name: newToken(), username: 'rejected-user' },
        'https://pilot.example.test/mcp',
      ),
    ).rejects.toMatchObject({ code: 'SENSITIVE_CONTENT_DETECTED' });
    const team = randomUUID();
    const otherTeam = randomUUID();
    for (const [id, org, slug, label] of [
      [team, f.org, 'empty-team', 'Empty Team'],
      [otherTeam, f.otherOrg, 'different-org', 'Different Org'],
    ]) {
      await f.owner.query(
        `WITH stream AS (
          INSERT INTO app.handoff_workstreams(organization_id,slug,label) VALUES($1,$2,$3) RETURNING id
         ) INSERT INTO app.handoff_teams(id,organization_id,slug,label,default_workstream_id)
           SELECT $4,$1,$2,$3,id FROM stream`,
        [org, slug, label, id],
      );
    }
    expect(await control.listOnboardingTeams()).toEqual([{ id: team, label: 'Empty Team' }]);
    await expect(f.db.query('SELECT * FROM app.control_onboarding_teams()')).rejects.toThrow();
    await expect(
      db.query('SELECT app.control_claim_access_without_team(NULL,NULL,NULL)'),
    ).rejects.toThrow();
    const proof = randomBytes(32).toString('base64url');
    const pending = await control.requestAccess({ username: 'approval-fixture', proof });
    expect(await control.requestAccess({ username: 'approval-fixture', proof })).toEqual(pending);
    expect(JSON.stringify(await control.listAccessRequests())).not.toContain(proof);
    expect(JSON.stringify(await control.listAccessRequests())).not.toContain(tokenDigest(proof));
    await expect(db.query('SELECT * FROM app.access_requests')).rejects.toThrow();
    const applicantToken = newToken();
    const claim = { id: pending.id, proof, credential_hash: tokenDigest(applicantToken) };
    expect(await control.claimAccess(claim)).toEqual({ state: 'pending' });
    await expect(api.authenticateOrganization(`Bearer ${applicantToken}`)).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    await expect(control.claimAccess({ ...claim, proof: 'x'.repeat(43) })).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    const decision = {
      id: pending.id,
      pairing_code: pending.pairing_code,
      credential: {
        name: 'Approved device',
        username: 'approval-fixture',
        project_ids: [f.project],
      },
    };
    await expect(
      control.decideAccess({ ...decision, pairing_code: 'A'.repeat(10) }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await f.owner.query(
      'UPDATE app.control_login_bindings SET organization_id=$1 WHERE login_role=$2',
      [f.otherOrg, login],
    );
    expect(await control.listAccessRequests()).toEqual([]);
    await expect(control.decideAccess(decision)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(control.claimAccess(claim)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await f.owner.query(
      'UPDATE app.control_login_bindings SET organization_id=$1 WHERE login_role=$2',
      [f.org, login],
    );
    await expect(control.decideAccess({ ...decision, team_id: otherTeam })).rejects.toMatchObject({
      code: 'TEAM_UNAVAILABLE',
    });
    expect(await control.claimAccess(claim)).toEqual({ state: 'pending' });
    await expect(
      control.requestAccess({ username: 'approval-fixture', proof, team_id: team }),
    ).rejects.toThrow();
    await expect(
      control.requestAccess({ username: 'request-renewal', proof, auto_renew: true }),
    ).rejects.toThrow();
    await expect(control.claimAccess({ ...claim, auto_renew: true })).rejects.toThrow();
    for (const invalid of [
      { ...decision, credential: null, auto_renew: true },
      { ...decision, credential: { ...decision.credential, days: 7 }, auto_renew: true },
      { ...decision, credential: { ...decision.credential, auto_renew: true } },
      { ...decision, auto_renew: 90 },
    ])
      await expect(control.decideAccess(invalid)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(await control.decideAccess({ ...decision, team_id: team, auto_renew: true })).toEqual({
      decided: true,
    });
    expect(
      (await control.listAccessRequests()).find((row) => (row as { id: string }).id === pending.id),
    ).toMatchObject({ state: 'approved', team_id: team });
    expect(
      (
        await f.owner.query('SELECT subject_id FROM app.handoff_team_members WHERE team_id=$1', [
          team,
        ])
      ).rows,
    ).toEqual([]);
    await expect(control.claimAccess({ ...claim, team_id: otherTeam })).rejects.toThrow();

    await expect(api.authenticateOrganization(`Bearer ${applicantToken}`)).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    const receipt = await control.claimAccess(claim);
    expect(receipt).toEqual({ state: 'claimed', credential_id: pending.id });
    expect(await control.claimAccess(claim)).toEqual(receipt);
    const renewable = (
      await f.owner.query(
        `SELECT c.renew_until, c.renew_until=c.created_at+interval '90 days' AS bounded,
      (SELECT count(*)::int FROM app.credential_control_events e WHERE e.credential_id=c.id AND e.action='renewal_enable') AS approvals
      FROM app.organization_credentials c WHERE c.id=$1`,
        [pending.id],
      )
    ).rows[0]!;
    expect(renewable).toMatchObject({ bounded: true, approvals: 1 });
    expect((await control.listCredentials()).credentials).toContainEqual(
      expect.objectContaining({ id: pending.id, renew_until: expect.any(String) }),
    );
    await expect(
      control.claimAccess({ ...claim, credential_hash: 'f'.repeat(64) }),
    ).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    const approved = await api.authenticateOrganization(`Bearer ${applicantToken}`);
    expect(
      (
        await f.owner.query('SELECT project_id FROM app.memberships WHERE subject_id=$1', [
          approved.subjectId,
        ])
      ).rows,
    ).toEqual([{ project_id: f.project }]);
    expect(
      (
        await f.owner.query(
          'SELECT team_id,subject_id FROM app.handoff_team_members WHERE team_id=$1',
          [team],
        )
      ).rows,
    ).toEqual([{ team_id: team, subject_id: approved.subjectId }]);
    expect(
      (await f.owner.query('SELECT route_id FROM app.handoff_team_routes WHERE team_id=$1', [team]))
        .rows,
    ).toEqual([]);
    const singleProof = randomBytes(32).toString('base64url');
    const single = await control.requestAccess({ username: 'single-term', proof: singleProof });
    const singleDecision = {
      id: single.id,
      pairing_code: single.pairing_code,
      credential: { subject_id: approved.subjectId, name: 'Single device', days: 30 },
    };
    await control.decideAccess({ ...singleDecision, auto_renew: true });
    await control.decideAccess(singleDecision);
    await control.claimAccess({
      id: single.id,
      proof: singleProof,
      credential_hash: tokenDigest(newToken()),
    });
    expect((await control.listCredentials()).credentials).toContainEqual(
      expect.objectContaining({ id: single.id, renew_until: null }),
    );
    const declined = await control.requestAccess({
      username: 'declined-fixture',
      proof: 'b'.repeat(43),
    });
    await control.decideAccess({
      id: declined.id,
      pairing_code: declined.pairing_code,
      credential: null,
    });
    expect(await control.claimAccess({ ...claim, id: declined.id, proof: 'b'.repeat(43) })).toEqual(
      { state: 'denied' },
    );
  } finally {
    await f.db.close();
  }
});
