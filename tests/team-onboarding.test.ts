import { setupPage } from '../scripts/setup-page.js';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { buildAdminDashboard } from '../scripts/admin-dashboard-app.js';
import {
  enableClaudeMarketplaceUpdates,
  preparePackages,
  maintainManagedConnection,
  refreshRuntime,
} from '../scripts/team-installer.js';
import { teamMcp, teamPrompt } from '../scripts/team-runtime.js';
import { ContextService } from '../packages/application/src/index.js';
import type { Database } from '../packages/storage/src/index.js';
import { fixture } from './helpers.js';

test('daily renewal and runtime updates proceed independently and report partial failures', async () => {
  const origin = 'https://pilot.example.test';
  const refresh = vi.fn(async () => {});
  const renew = vi.fn(async () => 'renewed' as const);
  const failed = async () => {
    throw Error('offline');
  };
  await expect(maintainManagedConnection('fixture', origin, failed, renew)).rejects.toThrow(
    'maintenance incomplete',
  );
  expect(renew).toHaveBeenCalledWith(origin);
  await expect(maintainManagedConnection('fixture', origin, refresh, failed)).rejects.toThrow(
    'maintenance incomplete',
  );
  expect(refresh).toHaveBeenCalledWith('fixture', origin);
  expect(await maintainManagedConnection('fixture', origin, refresh, renew)).toBe('renewed');
});

test('Claude setup enables only the pilot marketplace and leaves repeated setup idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-claude-updates-'));
  const directory = join(root, 'claude');
  const origin = 'https://pilot.example.test';
  const source = { source: 'url', url: origin + '/plugins/marketplace.json' };
  const target = join(directory, 'settings.json');
  try {
    await enableClaudeMarketplaceUpdates(directory, origin);
    expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({
      extraKnownMarketplaces: { 'relory-team': { source, autoUpdate: true } },
    });
    const settings = {
      enabledPlugins: { 'unrelated@tools': true },
      additionalMarketplaces: {
        tools: { source: { source: 'github', repo: 'fixture/tools' }, autoUpdate: false },
        'relory-team': { source, autoUpdate: false },
      },
      env: { DISABLE_AUTOUPDATER: '1' },
    };
    await writeFile(target, JSON.stringify(settings));
    await enableClaudeMarketplaceUpdates(directory, origin);
    const updated = await readFile(target, 'utf8');
    settings.additionalMarketplaces['relory-team'].autoUpdate = true;
    expect(JSON.parse(updated)).toEqual(settings);
    await enableClaudeMarketplaceUpdates(directory, origin);
    expect(await readFile(target, 'utf8')).toBe(updated);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('Claude setup preserves conflicting marketplaces and refuses unsafe settings paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-claude-updates-'));
  const origin = 'https://pilot.example.test';
  const target = join(root, 'settings.json');
  const plugins = join(root, 'plugins');
  const cached = join(plugins, 'known_marketplaces.json');
  const marketplace = { source: { source: 'url', url: 'https://other.example.test/catalog.json' } };
  const existing = JSON.stringify({ extraKnownMarketplaces: { 'relory-team': marketplace } });
  try {
    await writeFile(target, existing);
    await expect(enableClaudeMarketplaceUpdates(root, origin)).rejects.toThrow('different Relory');
    expect(await readFile(target, 'utf8')).toBe(existing);
    await writeFile(target, '{}');
    await mkdir(plugins);
    await writeFile(cached, JSON.stringify({ 'relory-team': marketplace }));
    await expect(enableClaudeMarketplaceUpdates(root, origin)).rejects.toThrow('different Relory');
    expect(await readFile(target, 'utf8')).toBe('{}');
    await rm(cached);
    await rm(target);
    const unrelated = join(root, 'unrelated.json');
    await writeFile(unrelated, '{}');
    await symlink(unrelated, target);
    await expect(enableClaudeMarketplaceUpdates(root, origin)).rejects.toThrow();
    expect(await readFile(unrelated, 'utf8')).toBe('{}');
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('invite creation requires the operator, redemption rejects cross-origin requests and replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-onboarding-'));
  await writeFile(join(root, 'relory-setup.mjs'), 'export {};');
  const origin = 'https://team.example.test';
  const service = new ContextService({} as Database);
  let issued = 0;
  service.issueCredential = async (input) => {
    expect(input).toMatchObject({ name: 'Fixture device', username: 'fixture' });
    issued += 1;
    return {
      credential_type: 'organization',
      credential_id: randomUUID(),
      name: 'Fixture device',
      subject_id: 'fixture-subject',
      token: 'synthetic-fixture-credential',
      expires_at: '2027-01-01T00:00:00.000Z',
      mcp_url: origin + '/mcp',
    };
  };
  const app = await buildAdminDashboard({
    token: 'a'.repeat(43),
    origin: 'http://127.0.0.1:3728',
    publicOrigin: origin,
    staticRoot: root,
    snapshot: async () => ({}),
    control: { service, publicMcpUrl: origin + '/mcp' },
  });
  const headers = { host: 'team.example.test', origin };
  const payload = { name: 'Fixture device', username: 'fixture' };
  try {
    expect(
      (await app.inject({ method: 'POST', url: '/admin/enrollment', headers, payload })).statusCode,
    ).toBe(401);
    const login = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers,
      payload: { token: 'a'.repeat(43) },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const command = await app.inject({
      method: 'POST',
      url: '/admin/enrollment',
      headers: { ...headers, cookie },
      payload,
    });
    expect(command.statusCode).toBe(200);
    expect(command.body).not.toContain('synthetic-fixture-credential');
    expect(issued).toBe(0);
    const invite = JSON.parse(command.body).setup_command.match(/'([A-Za-z0-9_-]{43})'/)[1];
    const redeem = (o: string, code: string) =>
      app.inject({
        method: 'POST',
        url: '/enrollment/redeem',
        headers: { ...headers, origin: o },
        payload: { invite: code },
      });
    expect((await redeem('https://foreign.example', invite)).statusCode).toBe(403);
    expect((await redeem(origin, 'z'.repeat(43))).statusCode).toBe(401);
    const result = await redeem(origin, invite);
    expect(result.statusCode).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect((await redeem(origin, invite)).statusCode).toBe(401);
    expect(issued).toBe(1);
    const expiring = await service.createEnrollment(payload);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiring.expires_at) + 1);
    try {
      await expect(
        service.redeemEnrollment({ invite: expiring.invite }, origin + '/mcp'),
      ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    } finally {
      clock.mockRestore();
    }
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an incomplete or modified update leaves the last working hooks installed', async () => {
  const runtime = Buffer.from('working modules');
  const root = await mkdtemp(join(tmpdir(), 'relory-update-'));
  const digest = createHash('sha256').update(runtime).digest('hex');
  const origin = 'https://team.example.test';
  try {
    await refreshRuntime(root, origin, async (_, path) =>
      path.endsWith('.json') ? Buffer.from(JSON.stringify({ sha256: digest })) : runtime,
    );
    await expect(
      refreshRuntime(root, origin, async (_, path) =>
        path.endsWith('.json')
          ? Buffer.from(JSON.stringify({ sha256: 'a'.repeat(64) }))
          : Buffer.from('incomplete modules'),
      ),
    ).rejects.toThrow('digest');
    expect(await readFile(join(root, 'runtime.mjs'))).toEqual(runtime);
    const next = Buffer.from('new working modules');
    await refreshRuntime(root, origin, async (_, path) =>
      path.endsWith('.json')
        ? Buffer.from(JSON.stringify({ sha256: createHash('sha256').update(next).digest('hex') }))
        : next,
    );
    await expect(
      refreshRuntime(root, origin, async () => {
        throw Error('Offline');
      }),
    ).rejects.toThrow('Offline');
    expect(await readFile(join(root, 'runtime.mjs'))).toEqual(next);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the reusable setup command carries no credential and only the operator sees or decides requests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-access-http-'));
  await writeFile(join(root, 'relory-setup.mjs'), 'export {};');
  const origin = 'https://team.example.test';
  const service = new ContextService({} as Database);
  const teamId = randomUUID();
  const decisions: unknown[] = [];
  service.listOnboardingTeams = async () => [{ id: teamId, label: 'Empty Team' }];
  service.listAccessRequests = async () => [{ username: 'fixture', state: 'pending' }];
  const request = {
    id: randomUUID(),
    username: 'fixture',
    pairing_code: 'ABCDEF0123',
    expires_at: '2027-01-01T00:00:00Z',
  };
  service.requestAccess = async () => request;
  service.claimAccess = async () => ({ state: 'pending' });
  service.decideAccess = async (decision) => {
    decisions.push(decision);
    return { decided: true };
  };
  const app = await buildAdminDashboard({
    token: 'a'.repeat(43),
    origin: 'http://127.0.0.1:3728',
    publicOrigin: origin,
    staticRoot: root,
    snapshot: async () => ({}),
    control: { service, publicMcpUrl: origin + '/mcp' },
  });
  const headers = { host: 'team.example.test', origin };
  try {
    expect(
      (await app.inject({ method: 'GET', url: '/admin/access-requests', headers })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'POST', url: '/admin/access-requests', headers, payload: {} }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/enrollment/request',
          headers: { ...headers, origin: 'https://attacker.example' },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    const login = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers,
      payload: { token: 'a'.repeat(43) },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const listed = await app.inject({
      method: 'GET',
      url: '/admin/access-requests',
      headers: { ...headers, cookie },
    });
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(listed.json()).toMatchObject({
      requests: [{ username: 'fixture', state: 'pending' }],
      teams: [{ id: teamId, label: 'Empty Team' }],
    });
    expect(listed.json().setup_command).toContain("'request' 'https://team.example.test'");
    expect(listed.json().setup_command).not.toMatch(/'([A-Za-z0-9_-]{43})'/);
    const publicExamplep = await app.inject({ method: 'GET', url: '/setup', headers });
    expect(publicExamplep.statusCode).toBe(200);
    expect(publicExamplep.headers['content-type']).toContain('text/plain');
    expect(publicExamplep.headers['cache-control']).toBe('no-store');
    expect(publicExamplep.body).toBe(listed.json().setup_command + '\n');

    const setup = (accept: string) =>
      app.inject({ method: 'GET', url: '/setup', headers: { ...headers, accept } });
    const browser = await setup('text/html,application/xhtml+xml,*/*;q=0.8');
    expect(browser.statusCode).toBe(200);
    expect(browser.headers['content-type']).toContain('text/html');
    expect(browser.headers.vary).toBe('Accept');
    expect(browser.headers['cache-control']).toBe('no-store');
    expect(browser.body).toContain('internal engineering pilot');
    expect(browser.body).toContain('verification code');
    expect(browser.body).toContain('href="/relory-setup.mjs"');
    expect(browser.body).toContain(publicExamplep.body.trim().replaceAll('&', '&amp;'));
    for (const accept of ['*/*', 'text/plain,text/html;q=0.1', 'text/html;q=0']) {
      const cli = await setup(accept);
      expect(cli.headers['content-type']).toContain('text/plain');
      expect(cli.body).toBe(publicExamplep.body);
    }

    expect(
      (
        await app.inject({ method: 'POST', url: '/enrollment/request', headers, payload: {} })
      ).json(),
    ).toEqual(request);
    expect(
      (await app.inject({ method: 'POST', url: '/enrollment/claim', headers, payload: {} })).json(),
    ).toEqual({ state: 'pending' });
    expect(decisions).toHaveLength(0);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/access-requests',
          headers: { ...headers, cookie },
          payload: {
            id: request.id,
            pairing_code: request.pairing_code,
            credential: { username: request.username },
            team_id: teamId,
          },
        })
      ).statusCode,
    ).toBe(200);
    expect(decisions).toEqual([expect.objectContaining({ id: request.id, team_id: teamId })]);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('managed prompts and tool discovery stay advisory when the real Relory socket goes down', async () => {
  let calls = 0;
  let pending: { pending: boolean; notice?: string } = { pending: true };
  const backend = createServer((_req, res) => {
    calls++;
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: JSON.stringify(pending) }] },
      }),
    );
  });
  await new Promise<void>((done) => backend.listen(0, '127.0.0.1', done));
  const address = backend.address();
  if (!address || typeof address === 'string') throw Error();
  const origin = `http://127.0.0.1:${address.port}`;
  const connect = async () => ({ url: origin + '/mcp', token: 'fixture' });
  const clients = ['claude', 'codex', 'gemini', 'pi', 'opencode'];
  for (const client of clients)
    expect(await teamPrompt(origin, client, connect)).toMatch(/handoff/);
  expect(calls).toBe(clients.length);
  const unapproved = await teamMcp(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'publish_context',
      },
    },
    origin,
    'claude',
    connect,
  );
  expect(unapproved.error.message).toContain('structured handoffs');
  expect(calls).toBe(clients.length);
  pending = { pending: true, notice: 'A teammate replied. Ready to review?' };
  for (const client of clients)
    expect(await teamPrompt(origin, client, connect)).toBe(pending.notice);
  pending = { pending: true, notice: '\u0000should not display' };
  expect(await teamPrompt(origin, 'claude', connect)).toMatch(/unread|handoff/);
  expect(await teamPrompt(origin, 'claude', connect)).not.toContain('should not display');
  pending = { pending: false, notice: 'No unread items.' };
  expect(await teamPrompt(origin, 'codex', connect)).toBe('');
  backend.closeAllConnections();
  await new Promise<void>((done) => backend.close(() => done()));
  for (const client of clients) {
    expect(await teamPrompt(origin, client, connect)).toBe('');
    const init = await teamMcp(
      { jsonrpc: '2.0', id: 2, method: 'initialize' },
      origin,
      client,
      connect,
    );
    expect(init.result.serverInfo.name).toBe('relory');
    const listing = await teamMcp(
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      origin,
      client,
      connect,
    );
    expect(listing.result.tools).toEqual([]);
  }
});

test('native bundles wire only advisory hooks and use a shared credential-free MCP command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-hosts-'));
  try {
    await preparePackages(root, 'https://team.example.test', process.execPath);
    for (const [client, path, prompt, stop] of [
      ['claude', 'claude/plugins/relory-inbox', 'UserPromptSubmit', 'Stop'],
      ['codex', 'codex/plugins/relory-inbox', 'UserPromptSubmit', 'Stop'],
      ['gemini', 'gemini', 'BeforeAgent', 'AfterAgent'],
    ] as const) {
      const { hooks } = JSON.parse(await readFile(join(root, path, 'hooks/hooks.json'), 'utf8'));
      expect(Object.keys(hooks)).toEqual([prompt, stop]);
      expect(hooks[prompt][0].hooks[0]).not.toHaveProperty('onFailure');
      expect(hooks[stop][0].hooks[0].command).toContain(
        `'stop' 'https://team.example.test' '${client}'`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('managed approvals require an explicit project selection or confirmed organization access', async () => {
  const f = await fixture();
  try {
    const login = (await f.owner.query('SELECT session_user AS name')).rows[0]?.name;
    await f.owner.query('INSERT INTO app.control_login_bindings VALUES($1,$2)', [login, f.org]);
    const db: Database = {
      query: async (sql, params) => {
        await f.owner.query('BEGIN');
        try {
          await f.owner.query('SET LOCAL ROLE context_control');
          const result = await f.owner.query(sql, params);
          await f.owner.query('COMMIT');
          return result;
        } catch (error) {
          await f.owner.query('ROLLBACK');
          throw error;
        }
      },
      transaction: async () => {
        throw Error('Not used');
      },
      close: async () => {},
    };
    const control = new ContextService(db);
    const proof = 'a'.repeat(43);
    const pending = await control.requestAccess({ username: 'scope-fixture', proof });
    const decision = {
      id: pending.id,
      pairing_code: pending.pairing_code,
      credential: { name: 'Managed setup', username: 'scope-fixture' },
    };
    for (const invalid of [
      decision,
      { ...decision, organization_scope_confirmed: false },
      { ...decision, organization_scope_confirmed: 'true' },
      { ...decision, credential: { ...decision.credential, project_ids: [] } },
      {
        ...decision,
        organization_scope_confirmed: true,
        credential: { ...decision.credential, project_ids: [f.project] },
      },
      { ...decision, organization_scope_confirmed: true, credential: null },
    ]) {
      await expect(control.decideAccess(invalid)).rejects.toThrow();
    }
    expect(
      await control.claimAccess({
        id: pending.id,
        proof,
        credential_hash: 'a'.repeat(64),
      }),
    ).toEqual({ state: 'pending' });
    const root = await mkdtemp(join(tmpdir(), 'relory-scope-http-'));
    await writeFile(join(root, 'relory-setup.mjs'), 'export {};');
    const origin = 'https://team.example.test';
    const app = await buildAdminDashboard({
      token: 'a'.repeat(43),
      origin: 'http://127.0.0.1:3728',
      publicOrigin: origin,
      staticRoot: root,
      snapshot: async () => ({}),
      control: { service: control, publicMcpUrl: origin + '/mcp' },
    });
    try {
      const headers = { host: 'team.example.test', origin };
      const login = await app.inject({
        method: 'POST',
        url: '/admin/login',
        headers,
        payload: { token: 'a'.repeat(43) },
      });
      const cookie = String(login.headers['set-cookie']).split(';')[0]!;
      const post = (payload: unknown) =>
        app.inject({
          method: 'POST',
          url: '/admin/access-requests',
          headers: { ...headers, cookie, 'content-type': 'application/json' },
          payload: JSON.stringify(payload),
        });
      const rejected = await post(decision);
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toMatchObject({ code: 'INVALID_INPUT' });
      const accepted = await post({
        ...decision,
        credential: { ...decision.credential, project_ids: [f.project] },
      });
      expect(accepted.statusCode).toBe(200);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
    await control.claimAccess({ id: pending.id, proof, credential_hash: 'a'.repeat(64) });
    const membership = await f.owner.query(
      'SELECT m.project_id FROM app.memberships m JOIN app.organization_credentials c ON c.subject_id=m.subject_id WHERE c.id=$1 ORDER BY m.project_id',
      [pending.id],
    );
    expect(membership.rows).toEqual([{ project_id: f.project }]);
    const organizationProof = 'b'.repeat(43);
    const organization = await control.requestAccess({
      username: 'organization-fixture',
      proof: organizationProof,
    });
    await control.decideAccess({
      id: organization.id,
      pairing_code: organization.pairing_code,
      credential: { name: 'Managed setup', username: 'organization-fixture' },
      organization_scope_confirmed: true,
    });
    await control.claimAccess({
      id: organization.id,
      proof: organizationProof,
      credential_hash: 'b'.repeat(64),
    });
    const all = await f.owner.query(
      'SELECT m.include_future_projects FROM app.organization_memberships m JOIN app.organization_credentials c ON c.subject_id=m.subject_id WHERE c.id=$1',
      [organization.id],
    );
    expect(all.rows).toEqual([{ include_future_projects: true }]);
    await f.owner.query(
      'INSERT INTO app.operator_subject_profiles(organization_id,subject_id,display_name,username) VALUES ($1,$2,$3,$4),($5,$6,$7,$8)',
      [
        f.org,
        f.subject,
        'Existing teammate',
        'existing-user',
        f.otherOrg,
        f.otherSubject,
        'Other organization',
        'other-user',
      ],
    );
    const existingProof = 'c'.repeat(43);
    const existingRequest = await control.requestAccess({
      username: 'Existing-User',
      proof: existingProof,
    });
    const duplicate = {
      name: 'Managed setup',
      username: 'Existing-User',
      project_ids: [f.project],
    };
    const existingDecision = { id: existingRequest.id, pairing_code: existingRequest.pairing_code };
    const matchingRequest = () =>
      expect.objectContaining({
        id: existingRequest.id,
        existing_profile: expect.objectContaining({
          id: f.subject,
          username: 'existing-user',
          disabled: false,
          memberships: expect.arrayContaining([
            { project_id: f.project, project_name: 'Provider', role: 'maintainer' },
          ]),
          memberships_truncated: false,
        }),
      });
    expect(await control.listAccessRequests()).toEqual(expect.arrayContaining([matchingRequest()]));
    await expect(
      control.decideAccess({
        ...existingDecision,
        pairing_code:
          (existingRequest.pairing_code[0] === '0' ? '1' : '0') +
          existingRequest.pairing_code.slice(1),
        credential: duplicate,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      control.decideAccess({ ...existingDecision, credential: duplicate }),
    ).rejects.toMatchObject({ code: 'IDENTITY_ALREADY_EXISTS' });
    await expect(
      control.decideAccess({
        ...existingDecision,
        credential: { name: 'Managed setup', subject_id: f.otherSubject },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      await control.claimAccess({
        id: existingRequest.id,
        proof: existingProof,
        credential_hash: 'c'.repeat(64),
      }),
    ).toEqual({ state: 'pending' });

    const requests = async () => (await control.listAccessRequests()) as { id: string }[];
    const foreignRequest = await control.requestAccess({
      username: 'other-user',
      proof: 'd'.repeat(43),
    });
    expect((await requests()).find((row) => row.id === foreignRequest.id)).not.toHaveProperty(
      'existing_profile',
    );

    const subjectIds = async () =>
      (
        await f.owner.query('SELECT id FROM app.subjects WHERE organization_id=$1 ORDER BY id', [
          f.org,
        ])
      ).rows;
    const beforeRepair = await subjectIds();
    await f.owner.query(
      "UPDATE app.access_requests SET state='approved', approval=$2 WHERE id=$1",
      [existingRequest.id, JSON.stringify(duplicate)],
    );
    expect((await requests()).find((row) => row.id === existingRequest.id)).toMatchObject({
      approval_needs_repair: true,
    });
    await control.decideAccess({
      ...existingDecision,
      credential: { name: 'Managed setup', subject_id: f.subject, role: 'maintainer' },
    });
    expect((await requests()).find((row) => row.id === existingRequest.id)).toMatchObject({
      approval_needs_repair: false,
    });
    await control.claimAccess({
      id: existingRequest.id,
      proof: existingProof,
      credential_hash: 'c'.repeat(64),
    });
    const credential = await f.owner.query(
      'SELECT subject_id, scopes FROM app.organization_credentials WHERE id=$1',
      [existingRequest.id],
    );
    expect(credential.rows).toEqual([
      { subject_id: f.subject, scopes: expect.arrayContaining(['context:read', 'context:review']) },
    ]);
    expect(await subjectIds()).toEqual(beforeRepair);
  } finally {
    await f.db.close();
  }
});

test('setup page explains ngrok and displays the command as inert text', () => {
  const browser = setupPage(
    '</textarea><script>alert(1)</script> &',
    'https://pilot.ngrok-free.dev',
  );
  expect(browser).toContain('Why this link uses ngrok');
  expect(browser).toContain('ngrok terminates HTTPS');
  expect(browser).toContain('&lt;/textarea&gt;&lt;script&gt;alert(1)&lt;/script&gt; &amp;');
  expect(browser).not.toContain('<script>');
  expect(setupPage('fixture', 'https://pilot.example.test')).not.toContain(
    'Why this link uses ngrok',
  );
});
