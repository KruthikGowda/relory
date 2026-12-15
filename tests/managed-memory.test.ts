import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { fixture as databaseFixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { managedMemoryHook } from '../scripts/managed-memory.js';
import { managedWorkspace, normalizeManagedRepository } from '../scripts/workspace-remote.js';
import { teamMcp } from '../scripts/team-runtime.js';
import {
  workspaceConsent,
  workspaceConsentIdentity,
  resetWorkspaceConsent,
} from '../scripts/workspace-consent.js';

const exec = promisify(execFile);
const project = '11111111-1111-4111-8111-111111111111';
const record = '22222222-2222-4222-8222-222222222222';
const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const reply = (value: unknown) => ({
  result: { content: [{ type: 'text', text: JSON.stringify(value) }] },
});
async function fixture(origin = 'https://github.com/Example/Widget.git') {
  const base = await mkdtemp(join(tmpdir(), 'relory-managed-test-'));
  temporary.push(base);
  const cwd = join(base, 'workspace');
  await mkdir(cwd);
  const git = async (...args: string[]) =>
    exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd });
  await git('init', '-q');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await git('remote', 'add', 'origin', origin);
  await writeFile(join(cwd, 'src.ts'), 'export interface Item {\n  name: string;\n}\n');
  await git('add', 'src.ts');
  await git('commit', '-qm', 'fixture');
  return { cwd, base, directory: join(base, 'private'), git };
}

test('normalizes credential-free GitHub and GitLab HTTPS and SSH remotes', () => {
  expect(normalizeManagedRepository('https://GitHub.com/Example/Widget.git')).toBe(
    'github.com/example/widget',
  );
  expect(normalizeManagedRepository('https://GitHub.com/Example/Widget.git/')).toBe(
    'github.com/example/widget',
  );
  expect(normalizeManagedRepository('git@GitLab.example.com:Group/Sub/Widget.git')).toBe(
    'gitlab.example.com/group/sub/widget',
  );
  expect(normalizeManagedRepository('ssh://git@github.com/Example/Widget.git')).toBe(
    'github.com/example/widget',
  );
  expect(normalizeManagedRepository('ssh://git@github.com:22/Example/Widget.git')).toBe(
    'github.com/example/widget',
  );
  for (const remote of [
    'https://user:password@github.com/example/widget.git',
    'https://token@github.com/example/widget',
    'https://github.com/example/widget?token=hidden',
    'https://github.com/example/../other/widget',
    'file:///workspace/example/widget',
    '/workspace/example/widget',
    'git@github.com:example/%2e%2e/widget',
    'ssh://git@github.com:2222/example/widget.git',
  ])
    expect(normalizeManagedRepository(remote)).toBeUndefined();
});

test('retries idempotent registration after transient worker responses', async () => {
  const f = await fixture();
  const calls: string[] = [];
  let attempts = 0;
  const input = { cwd: f.cwd };
  await managedMemoryHook(
    'prompt',
    input,
    'identity-fixture',
    async (name) => {
      calls.push(name);
      attempts++;
      return attempts < 3
        ? reply({ status: 'error', code: 'SERVICE_UNAVAILABLE' })
        : reply({ status: 'ok', project: { id: project } });
    },
    { directory: f.directory, consent: async () => true },
  );
  expect(calls).toEqual(['ensure_workspace', 'ensure_workspace', 'ensure_workspace']);
});

test('does not retry application or JSON-RPC registration denials', async () => {
  for (const denied of [
    {
      result: {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ status: 'error', code: 'FORBIDDEN' }) }],
      },
    },
    { error: { code: -32000, message: 'Not authorized' } },
  ]) {
    const f = await fixture();
    let calls = 0;
    await managedMemoryHook(
      'prompt',
      { cwd: f.cwd },
      'identity-fixture',
      async () => {
        calls++;
        return denied;
      },
      { directory: f.directory, consent: async () => true },
    );
    expect(calls).toBe(1);
  }
});

test('retries transient teamMcp registration transport and recovers after gateway failures', async () => {
  const f = await fixture();
  const origin = 'https://registration.example.invalid';
  const token = 'ctx_' + 'a'.repeat(43);
  const endpoint = origin + '/mcp';
  const repository = 'github.com/example/widget';
  await workspaceConsent(repository, workspaceConsentIdentity(endpoint, token), {
    prompt: async () => true,
  });
  try {
    for (const failure of [502, 503, 504, 'throw'] as const) {
      let attempts = 0;
      vi.stubGlobal('fetch', async () => {
        attempts++;
        if (attempts === 1) {
          if (failure === 'throw') throw Error('synthetic network failure');
          return new Response(null, { status: failure });
        }
        return Response.json({
          result: {
            content: [
              { type: 'text', text: JSON.stringify({ status: 'ok', project: { id: project } }) },
            ],
          },
        });
      });
      await managedMemoryHook(
        'prompt',
        { cwd: f.cwd },
        workspaceConsentIdentity(endpoint, token),
        (name, args) =>
          teamMcp(
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
            origin,
            'codex',
            async () => ({ url: endpoint, token }),
            f.cwd,
          ),
        { consent: async () => true },
      );
      expect(attempts).toBe(2);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

test('captures screened declarations, retries only after verification and deduplicates receipts', async () => {
  const f = await fixture();
  const input = { cwd: f.cwd, session_id: 'session_fixture' };
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let ready = false,
    available = false;
  const call = async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === 'ensure_workspace')
      return reply(ready ? { status: 'ok', project: { id: project } } : { status: 'pending' });
    return available ? reply({ status: 'ok', id: record, version: 1 }) : reply({ status: 'error' });
  };
  await managedMemoryHook('prompt', input, 'identity-fixture', call, {
    directory: f.directory,
    consent: async () => true,
  });
  await writeFile(
    join(f.cwd, 'src.ts'),
    'export interface Item {\n  name: string;\n  count: number;\n}\n',
  );
  await writeFile(join(f.cwd, 'notes.md'), 'Private document that must never be captured.');
  await managedMemoryHook('stop', input, 'identity-fixture', call, {
    directory: f.directory,
    consent: async () => true,
  });
  expect(calls.filter((c) => c.name === 'propose_context')).toHaveLength(0);
  ready = true;
  await managedMemoryHook('prompt', input, 'identity-fixture', call, {
    directory: f.directory,
    consent: async () => true,
  });
  const failed = calls.find((c) => c.name === 'propose_context')!;
  expect(failed.args).toMatchObject({
    project,
    reusable: false,
    kind: 'api_contract',
    paths: ['src.ts'],
  });
  expect(String(failed.args.content)).toContain('count: number');
  expect(JSON.stringify(calls)).not.toContain(f.cwd);
  expect(JSON.stringify(calls)).not.toContain('Private document');
  expect(calls[0]?.args).toEqual({ repository: 'github.com/example/widget', confirmed: true });
  available = true;
  await managedMemoryHook('prompt', input, 'identity-fixture', call, {
    directory: f.directory,
    consent: async () => true,
  });
  const attempts = calls.filter((c) => c.name === 'propose_context');
  expect(attempts).toHaveLength(2);
  expect(attempts[1]?.args.idempotency_key).toBe(attempts[0]?.args.idempotency_key);
  await managedMemoryHook('prompt', input, 'identity-fixture', call, {
    directory: f.directory,
    consent: async () => true,
  });
  expect(calls.filter((c) => c.name === 'propose_context')).toHaveLength(2);
});

test('does not select another project without a valid origin or reuse a different identity queue', async () => {
  const f = await fixture('https://gitlab.example.com/group/widget.git');
  expect(await managedWorkspace(f.cwd)).toMatchObject({
    repository: 'gitlab.example.com/group/widget',
  });
  const calls: string[] = [];
  const call = async (name: string) => {
    calls.push(name);
    return reply({ status: 'pending' });
  };
  const input = { cwd: f.cwd, session_id: 'session_fixture' };
  await managedMemoryHook('prompt', input, 'identity-one', call, {
    directory: f.directory,
    consent: async () => true,
  });
  await writeFile(join(f.cwd, 'src.ts'), 'export type Item = { count: number };\n');
  await managedMemoryHook('stop', input, 'identity-one', call, {
    directory: f.directory,
    consent: async () => true,
  });
  calls.length = 0;
  await managedMemoryHook('prompt', input, 'identity-two', call, {
    directory: f.directory,
    consent: async () => true,
  });
  expect(calls).toEqual(['ensure_workspace', 'ensure_workspace', 'ensure_workspace']);
  await f.git('remote', 'remove', 'origin');
  calls.length = 0;
  await managedMemoryHook('prompt', input, 'identity-one', call, {
    directory: f.directory,
    consent: async () => true,
  });
  await managedMemoryHook('stop', input, 'identity-one', call, {
    directory: f.directory,
    consent: async () => true,
  });
  expect(calls).toEqual([]);
});

test('managed tool rejects unscoped or reusable proposals before transport', async () => {
  const connect = async () => {
    throw Error('Transport should not run');
  };
  for (const args of [
    { content: 'A fact' },
    { project, reusable: true, content: 'A fact' },
    { project, workspace: '/private/workspace', content: 'A fact' },
  ]) {
    const result = await teamMcp(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'propose_context', arguments: args },
      },
      'https://example.invalid',
      'codex',
      connect,
    );
    expect(result?.error?.message).toContain('Select an authorized project');
  }
});

test('consent is explicit, scoped, remembered, and reset locally', async () => {
  const base = await mkdtemp(join(tmpdir(), 'relory-consent-test-'));
  temporary.push(base);
  const directory = join(base, 'choices');
  const repo = 'github.com/example/widget';
  const other = 'gitlab.example.com/group/widget';
  const identity = workspaceConsentIdentity('https://example.invalid/mcp', 'synthetic-credential');
  let asked = 0;
  const yes = {
    directory,
    prompt: async () => {
      asked++;
      return true;
    },
  };
  expect(await workspaceConsent(repo, identity, { directory, prompt: async () => undefined })).toBe(
    false,
  );
  expect(await workspaceConsent(repo, identity, yes)).toBe(true);
  expect(await workspaceConsent(repo, identity, yes)).toBe(true);
  expect(asked).toBe(1);
  expect(await workspaceConsent(other, identity, { directory, prompt: async () => false })).toBe(
    false,
  );
  expect(await workspaceConsent(other, identity, yes)).toBe(false);
  expect(asked).toBe(1);
  expect(
    await workspaceConsent(repo, 'different identity', { directory, prompt: async () => false }),
  ).toBe(false);
  await resetWorkspaceConsent(repo, identity, { directory });
  expect(await workspaceConsent(repo, identity, { directory, prompt: async () => false })).toBe(
    false,
  );
});

test('declining consent prevents baseline capture and all repository requests', async () => {
  const f = await fixture();
  const calls: string[] = [];
  const options = { directory: f.directory, consent: async () => false };
  const input = { cwd: f.cwd, session_id: 'session_fixture' };
  const call = async (name: string) => {
    calls.push(name);
    return {};
  };
  await managedMemoryHook('prompt', input, 'identity-fixture', call, options);
  await writeFile(join(f.cwd, 'src.ts'), 'export type Item = { count: number };\n');
  await managedMemoryHook('stop', input, 'identity-fixture', call, options);
  expect(calls).toEqual([]);
  await expect(readdir(f.directory)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('managed discovery drives general delivery, consented GitHub enrollment, memory and linked delivery over MCP', async () => {
  expect(homedir()).toBe(process.env.RELORY_TEST_PRIVATE_HOME);
  const checkout = await fixture();
  const repository = 'github.com/example/widget';
  const f = await databaseFixture();
  const listener = createServer();
  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error('Expected a loopback port');
  await new Promise<void>((done) => listener.close(() => done()));
  const origin = 'http://127.0.0.1:' + address.port;
  const app = await buildApp({ db: f.db, publicUrl: origin, rateLimit: 1000 });
  const sender = newToken(),
    reader = newToken(),
    person = randomUUID();
  try {
    await app.listen({ host: '127.0.0.1', port: address.port });
    await f.owner.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
      person,
      f.org,
    ]);
    for (const [id, name, token] of [
      [f.subject, 'Fixture Sender', sender],
      [person, 'Fixture Reviewer', reader],
    ] as const) {
      await f.owner.query(
        "INSERT INTO app.organization_memberships(organization_id,subject_id,role) VALUES($1,$2,'contributor')",
        [f.org, id],
      );
      await f.owner.query(
        'INSERT INTO app.operator_subject_profiles(organization_id,subject_id,display_name) VALUES($1,$2,$3)',
        [f.org, id, name],
      );
      await f.owner.query(
        "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,ARRAY['context:read','context:publish','work:write'],now()+interval '1 hour')",
        [randomUUID(), f.org, id, tokenDigest(token)],
      );
    }
    const rpc = (
      method: string,
      params: Record<string, unknown>,
      token = sender,
      client = 'codex',
    ) =>
      teamMcp(
        { jsonrpc: '2.0', id: 1, method, params },
        origin,
        client,
        async () => ({ url: origin + '/mcp', token }),
        checkout.cwd,
      );
    const invoke = async (name: string, args: object, token = sender) => {
      const response = await rpc('tools/call', { name, arguments: args }, token);
      expect(response.error).toBeUndefined();
      return JSON.parse(response.result.content[0].text);
    };
    for (const client of ['codex', 'claude']) {
      const catalog = (await rpc('tools/list', {}, sender, client)).result.tools;
      const fields = (name: string) =>
        catalog.find((tool: { name: string }) => tool.name === name).inputSchema.properties;
      expect(Object.keys(fields('send_to_teammate'))).toEqual(
        expect.arrayContaining([
          'request_id',
          'delivery',
          'recipient',
          'note',
          'project_id',
          'memory_ref',
          'topics',
          'update',
        ]),
      );
      expect(fields('send_to_teammate').delivery.enum).toEqual(
        expect.arrayContaining(['message', 'status', 'coordination']),
      );
      expect(Object.keys(fields('ensure_workspace'))).toEqual(
        expect.arrayContaining(['repository', 'confirmed']),
      );
      expect(Object.keys(fields('propose_context'))).toContain('project');
      expect(fields('get_context').brief.enum).toContain('onboarding');
      expect(Object.keys(fields('feedback_context'))).toContain('rating');
    }
    const general = {
      delivery: 'message',
      recipient: 'Fixture Reviewer',
      workstream: 'general',
      request_id: randomUUID(),
      note: 'Two components are ready for review. See PR #215 and PR #216.',
    };
    const invalid = await invoke('send_to_teammate', { ...general, project_id: 'example-widget' });
    expect(invalid).toMatchObject({
      code: 'INVALID_INPUT',
      usage: expect.stringContaining('UUID'),
    });
    expect(JSON.stringify(invalid)).not.toContain(general.note);
    expect(
      (
        await f.owner.query(
          "select count(*)::int n from app.organization_activity_events where organization_id=$1 and operation='mcp.invalid.send_to_teammate' and outcome='denied'",
          [f.org],
        )
      ).rows[0]?.n,
    ).toBe(1);
    expect((await invoke('send_to_teammate', { ...general, topics: ['general'] })).code).toBe(
      'INVALID_INPUT',
    );
    const delivered = await invoke('send_to_teammate', general);
    expect(delivered.stage).toBe('requested');
    expect((await invoke('send_to_teammate', general)).id).toBe(delivered.id);
    const identity = workspaceConsentIdentity(origin + '/mcp', sender);
    const decisions: string[] = [];
    await managedMemoryHook(
      'prompt',
      { cwd: checkout.cwd },
      identity,
      (name, args) => rpc('tools/call', { name, arguments: args }),
      {
        consent: async (repo, id, options) => {
          expect(options?.waitForDecision).toBe(true);
          return workspaceConsent(repo, id, {
            prompt: async (remote) => {
              decisions.push(remote);
              return true;
            },
          });
        },
      },
    );
    expect(decisions).toEqual([repository]);
    const projects = (await invoke('list_projects', {})).projects;
    const project = projects.find((item: { name: string }) => item.name === repository)?.id;
    expect(project).toEqual(expect.any(String));
    expect((await invoke('ensure_workspace', { repository, confirmed: true })).project.id).toBe(
      project,
    );
    const saved = await invoke('propose_context', {
      project,
      idempotency_key: randomUUID(),
      kind: 'observation',
      title: 'Widget story',
      content: 'Widget examples use the compact variant.',
      paths: [],
      reusable: false,
    });
    expect(saved.status).toBe('ok');
    const brief = await invoke('get_context', {
      project,
      query: 'Widget',
      brief: 'onboarding',
      max_bytes: 12000,
    });
    expect(JSON.stringify(brief.related_context.knowledge_brief).includes(saved.id)).toBe(true);
    expect(
      (await invoke('feedback_context', { project, id: saved.id, version: 1, rating: 'useful' }))
        .feedback_status,
    ).toBe('recorded');
    const linked = await invoke('send_to_teammate', {
      ...general,
      request_id: randomUUID(),
      project_id: project,
      memory_ref: { id: saved.id, version: 1 },
    });
    expect(linked.stage).toBe('requested');
    const inbox = (await invoke('handoff_inbox', { view: 'inbox' }, reader)).handoffs;
    expect(inbox).toHaveLength(2);
    expect(inbox).toContainEqual(
      expect.objectContaining({ id: delivered.id, coordination_note: general.note }),
    );
    expect(inbox).toContainEqual(
      expect.objectContaining({
        id: linked.id,
        project_id: project,
        memory_reference: { id: saved.id, version: 1 },
      }),
    );
    expect((await invoke('read_context', { project, id: saved.id }, reader)).content).toBe(
      'Widget examples use the compact variant.',
    );
  } finally {
    await app.close();
    await f.db.close();
  }
});

test('a changed origin during consent does not register the wrong checkout', async () => {
  const f = await fixture();
  let calls = 0;
  await managedMemoryHook(
    'prompt',
    { cwd: f.cwd },
    'fixture',
    async () => {
      calls++;
    },
    {
      consent: async () => {
        await f.git('remote', 'set-url', 'origin', 'https://github.com/example/other.git');
        return true;
      },
    },
  );
  expect(calls).toBe(0);
});
