import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';

async function setup() {
  const f = await fixture();
  const app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3000', rateLimit: 10000 });
  const call = async (
    session: Awaited<ReturnType<typeof f.session>>,
    name: string,
    payload: unknown,
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/projects/${session.projectId}/${name}`,
      headers: { host: '127.0.0.1:3000', authorization: `Bearer ${session.token}` },
      payload: payload as object,
    });
  const explorer = await f.session(f.project, ['context:read', 'context:explore']);
  const regular = await f.session(f.project, ['context:read']);
  const writer = await f.session(f.unrelated, [
    'context:read',
    'context:read_restricted',
    'context:publish',
    'context:review',
  ]);
  const publish = async (overrides: Record<string, unknown> = {}) => {
    const proposed = await call(writer, 'propose_context', {
      idempotency_key: randomUUID(),
      kind: 'convention',
      title: 'Discovery boundary canary',
      content: 'Membership-only exploration body.',
      paths: ['docs/example'],
      ...overrides,
    });
    expect(proposed.statusCode).toBe(200);
    const accepted = await call(writer, 'review_context', {
      id: proposed.json().id,
      expected_version: proposed.json().version,
      state: 'accepted',
    });
    expect(accepted.statusCode).toBe(200);
    return { id: proposed.json().id, version: accepted.json().version };
  };
  return {
    f,
    app,
    call,
    explorer,
    regular,
    writer,
    publish,
    close: async () => {
      await app.close();
      await f.db.close();
    },
  };
}

test('live membership discovery spans projects without dependencies, with explicit scope and bounded metadata', async () => {
  const t = await setup();
  try {
    const record = await t.publish();
    const discovery = await t.call(t.explorer, 'explore_context', { project_id: t.f.unrelated });
    expect(discovery.statusCode).toBe(200);
    expect(discovery.json()).toMatchObject({
      discovery_scope: 'authorized_projects',
      relevance_gate: 'none',
      cache_policy: 'revalidate_before_use',
      results: [{ id: record.id, provider_project_id: t.f.unrelated }],
    });
    expect(discovery.body).not.toContain('Membership-only exploration body.');
    const direct = await t.call(t.explorer, 'read_context', {
      id: record.id,
      discovery_scope: 'authorized_projects',
    });
    expect(direct.statusCode).toBe(200);
    expect(direct.json().content).toContain('Membership-only');
    // Transaction-local mode must not leak into ordinary reads or searches, even on a pooled connection.
    expect((await t.call(t.explorer, 'read_context', { id: record.id })).statusCode).toBe(404);
    expect(
      (await t.call(t.explorer, 'search_context', { query: 'Discovery boundary canary' })).json()
        .results,
    ).toEqual([]);
    expect((await t.call(t.regular, 'explore_context', {})).statusCode).toBe(403);
    expect(
      (
        await t.call(t.regular, 'read_context', {
          id: record.id,
          discovery_scope: 'authorized_projects',
        })
      ).statusCode,
    ).toBe(403);
    const lexical = await t.call(t.explorer, 'explore_context', {
      query: 'unrelated_term_no_match',
      project_id: t.f.unrelated,
    });
    expect(lexical.json().results).toEqual([]);
    expect(
      (await t.call(t.explorer, 'explore_context', { project_id: t.f.unrelated })).json().results,
    ).toHaveLength(1);
    expect(
      (await t.call(t.explorer, 'explore_context', { project_id: t.f.foreign })).json().results,
    ).toEqual([]);
    await t.f.owner.query('DELETE FROM app.memberships WHERE project_id=$1 AND subject_id=$2', [
      t.f.unrelated,
      t.f.subject,
    ]);
    expect(
      (await t.call(t.explorer, 'explore_context', { project_id: t.f.unrelated })).json().results,
    ).toEqual([]);
    expect(
      (
        await t.call(t.explorer, 'read_context', {
          id: record.id,
          discovery_scope: 'authorized_projects',
        })
      ).statusCode,
    ).toBe(404);
  } finally {
    await t.close();
  }
});

test('exploration paginates within byte limits and excludes restricted records, revoked sessions and workers', async () => {
  const t = await setup();
  try {
    const allowed = [];
    for (let i = 0; i < 3; i++)
      allowed.push(await t.publish({ title: `${'界'.repeat(120)} ${i}` }));
    const restricted = await t.publish({ restricted: true, title: 'Restricted canary' });
    const found: string[] = [];
    let after: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await t.call(t.explorer, 'explore_context', {
        project_id: t.f.unrelated,
        max_bytes: 1024,
        limit: 1,
        ...(after ? { after } : {}),
      });
      expect(page.statusCode).toBe(200);
      expect(Buffer.byteLength(page.body)).toBeLessThanOrEqual(1024 + 64); // transport envelope
      found.push(...page.json().results.map((r: { id: string }) => r.id));
      if (!page.json().has_more) break;
      after = page.json().next_after;
      expect(after).toBeTruthy();
    }
    expect(found.sort()).toEqual(allowed.map((r) => r.id).sort());
    expect(
      (
        await t.call(t.explorer, 'read_context', {
          id: restricted.id,
          discovery_scope: 'authorized_projects',
        })
      ).statusCode,
    ).toBe(404);
    const worker = await t.f.session(
      t.f.project,
      ['context:read', 'context:publish', 'context:explore'],
      true,
    );
    expect((await t.call(worker, 'explore_context', {})).statusCode).toBe(403);
    await t.f.owner.query('UPDATE app.sessions SET revoked_at=clock_timestamp() WHERE id=$1', [
      t.explorer.id,
    ]);
    expect((await t.call(t.explorer, 'explore_context', {})).statusCode).toBe(401);
  } finally {
    await t.close();
  }
});

test('membership exploration continues to enforce source freshness and target recovery gates', async () => {
  const t = await setup();
  try {
    const record = await t.publish();
    const source = randomUUID();
    await t.f.owner.query(
      `INSERT INTO app.source_registry(id,organization_id,project_id,source_type,source_ref,state,webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag)
    VALUES($1,$2,$3,'gitlab_project','example/target','registered',$4,$5,$6)`,
      [source, t.f.org, t.f.unrelated, Buffer.alloc(32), Buffer.alloc(12), Buffer.alloc(16)],
    );
    await t.f.owner.query(
      'INSERT INTO app.source_record_lineage(organization_id,project_id,source_id,record_id) VALUES($1,$2,$3,$4)',
      [t.f.org, t.f.unrelated, source, record.id],
    );
    expect(
      (await t.call(t.explorer, 'explore_context', { project_id: t.f.unrelated })).json().results,
    ).toEqual([]);
    expect(
      (
        await t.call(t.explorer, 'read_context', {
          id: record.id,
          discovery_scope: 'authorized_projects',
        })
      ).statusCode,
    ).toBe(404);
    await t.f.owner.query(
      'UPDATE app.source_registry SET all_project_members_authorized=true,gitlab_acl_authorized=true,gitlab_acl_checked_at=clock_timestamp() WHERE id=$1',
      [source],
    );
    expect(
      (await t.call(t.explorer, 'explore_context', { project_id: t.f.unrelated })).json().results,
    ).toHaveLength(1);
    await t.f.owner.query(
      "UPDATE app.source_registry SET gitlab_acl_checked_at=clock_timestamp()-interval '16 minutes' WHERE id=$1",
      [source],
    );
    expect(
      (await t.call(t.explorer, 'explore_context', { project_id: t.f.unrelated })).json().results,
    ).toEqual([]);
    await t.f.owner.query(
      'UPDATE app.source_registry SET gitlab_acl_checked_at=clock_timestamp() WHERE id=$1',
      [source],
    );
    await t.f.owner.query(
      "INSERT INTO app.project_recovery_gates(organization_id,project_id,state) VALUES($1,$2,'pending')",
      [t.f.org, t.f.unrelated],
    );
    expect(
      (await t.call(t.explorer, 'explore_context', { project_id: t.f.unrelated })).json().results,
    ).toEqual([]);
    expect(
      (
        await t.call(t.explorer, 'read_context', {
          id: record.id,
          discovery_scope: 'authorized_projects',
        })
      ).statusCode,
    ).toBe(404);
  } finally {
    await t.close();
  }
});

test('native MCP advertises exploration only to its capability and records provider references', async () => {
  const t = await setup();
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } =
    await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'explorer-test', version: '1' });
  try {
    const record = await t.publish();
    await t.app.listen({ host: '127.0.0.1', port: 0 });
    const address = t.app.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test port');
    // Host validation stays enforced even when this test uses a dynamically assigned port.
    await t.app.close();
    const app = await buildApp({
      db: t.f.db,
      publicUrl: `http://127.0.0.1:${address.port}`,
      rateLimit: 10000,
    });
    try {
      await app.listen({ host: '127.0.0.1', port: address.port });
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${address.port}/mcp/projects/${t.f.project}`),
          { requestInit: { headers: { Authorization: `Bearer ${t.explorer.token}` } } },
        ),
      );
      const tools = await client.listTools();
      expect(tools.tools.map((x) => x.name)).toContain('explore_context');
      expect(tools.tools.map((x) => x.name)).not.toContain('propose_context');
      expect(Buffer.byteLength(JSON.stringify(tools.tools))).toBeLessThanOrEqual(14000);
      const result = await client.callTool({
        name: 'explore_context',
        arguments: { project_id: t.f.unrelated },
      });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain(record.id);
      const events = (
        await t.f.owner.query(
          "SELECT records FROM app.activity_events WHERE operation='explore_context' AND session_id=$1",
          [t.explorer.id],
        )
      ).rows;
      expect(events[0]?.records).toEqual([
        { id: record.id, provider_project_id: t.f.unrelated, version: record.version },
      ]);
    } finally {
      await client.close();
      await app.close();
    }
  } finally {
    await t.close();
  }
});

test('readiness fails closed when the required exploration schema marker is missing', async () => {
  const t = await setup();
  try {
    const ready = () => t.app.inject({ url: '/health/ready', headers: { host: '127.0.0.1:3000' } });
    expect((await ready()).statusCode).toBe(200);
    const marker = (
      await t.f.owner.query(
        "DELETE FROM public.schema_migrations WHERE name='057_authorized_project_exploration' RETURNING name,checksum,applied_at",
      )
    ).rows[0]!;
    try {
      expect((await ready()).statusCode).toBe(503);
    } finally {
      await t.f.owner.query(
        'INSERT INTO public.schema_migrations(name,checksum,applied_at) VALUES($1,$2,$3)',
        [marker.name, marker.checksum, marker.applied_at],
      );
    }
    expect((await ready()).statusCode).toBe(200);
  } finally {
    await t.close();
  }
});

test('optional role ceilings and expiring exceptions constrain explicit exploration without granting membership', async () => {
  const t = await setup();
  try {
    const record = await t.publish();
    const { org, project, consumer, unrelated, subject } = t.f;
    const read = () =>
      t.call(t.explorer, 'read_context', {
        id: record.id,
        discovery_scope: 'authorized_projects',
      });
    const explore = () => t.call(t.explorer, 'explore_context', { project_id: unrelated });
    expect((await read()).statusCode).toBe(200);
    await t.f.owner.query('INSERT INTO app.project_exploration_limits VALUES($1,$2,0,1,2)', [
      org,
      project,
    ]);
    await t.f.owner.query('INSERT INTO app.dependencies VALUES($1,$2,$3),($1,$3,$4)', [
      org,
      project,
      consumer,
      unrelated,
    ]);
    expect((await read()).statusCode).toBe(200);

    await t.f.owner.query(
      "UPDATE app.memberships SET role='contributor' WHERE project_id=$1 AND subject_id=$2",
      [project, subject],
    );
    expect((await read()).statusCode).toBe(404);
    expect((await explore()).json().results).toEqual([]);
    await expect(
      t.f.db.query('SELECT * FROM app.project_exploration_exceptions'),
    ).rejects.toThrow();

    await t.f.owner.query(
      `INSERT INTO app.project_exploration_exceptions
       VALUES($1,$2,$3,$4,'contributor',3,clock_timestamp()+interval '15 minutes')`,
      [org, project, unrelated, subject],
    );
    expect((await read()).statusCode).toBe(200);
    expect((await explore()).json().results).toContainEqual(
      expect.objectContaining({ id: record.id }),
    );
    expect(
      (
        await t.call(t.regular, 'read_context', {
          id: record.id,
          discovery_scope: 'authorized_projects',
        })
      ).statusCode,
    ).toBe(403);

    await t.f.owner.query(
      "UPDATE app.memberships SET role='reader' WHERE project_id=$1 AND subject_id=$2",
      [project, subject],
    );
    expect((await read()).statusCode).toBe(404);
    await t.f.owner.query(
      "UPDATE app.memberships SET role='contributor' WHERE project_id=$1 AND subject_id=$2",
      [project, subject],
    );

    await t.f.owner.query('DELETE FROM app.memberships WHERE project_id=$1 AND subject_id=$2', [
      consumer,
      subject,
    ]);
    expect((await explore()).json().results).toEqual([]);
    await t.f.owner.query("INSERT INTO app.memberships VALUES($1,$2,$3,'reader')", [
      org,
      consumer,
      subject,
    ]);
    await t.f.owner.query(
      "UPDATE app.project_exploration_exceptions SET expires_at=clock_timestamp()-interval '1 second'",
    );
    expect((await read()).statusCode).toBe(404);
    expect((await explore()).json().results).toEqual([]);
  } finally {
    await t.close();
  }
});
