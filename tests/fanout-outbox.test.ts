import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from './helpers.js';

let f: Awaited<ReturnType<typeof fixture>>;
let api: Awaited<ReturnType<typeof buildApp>> | undefined;
beforeAll(async () => {
  f = await fixture();
});
afterAll(async () => {
  await api?.close();
  await f?.db.close();
});

it('queues high-fanout source contracts and releases consumers only after bounded delivery', async () => {
  const sourceId = '10000000-0000-0000-0000-000000000001';
  const recordId = '20000000-0000-0000-0000-000000000001';
  const consumers: `${string}-${string}-${string}-${string}-${string}`[] = Array.from(
    { length: 100 },
    (_, index) =>
      `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}` as `${string}-${string}-${string}-${string}-${string}`,
  );
  await f.owner.query(
    `INSERT INTO app.projects(id,organization_id,name)
     SELECT id,$1,'Synthetic outbox consumer' FROM unnest($2::uuid[]) AS input(id)`,
    [f.org, consumers],
  );
  await f.owner.query('DELETE FROM app.dependencies WHERE provider_project_id=$1', [f.project]);
  await f.owner.query(
    `INSERT INTO app.dependencies(organization_id,consumer_project_id,provider_project_id)
     SELECT $1,consumer_id,$2 FROM unnest($3::uuid[]) AS input(consumer_id)`,
    [f.org, f.project, consumers],
  );
  await f.owner.query(
    `INSERT INTO app.memberships(organization_id,project_id,subject_id,role)
     SELECT $1,consumer_id,$2,'reader' FROM unnest($3::uuid[]) AS input(consumer_id)`,
    [f.org, f.subject, consumers],
  );
  await f.owner.query(
    `INSERT INTO app.source_registry(
       id,organization_id,project_id,source_type,source_ref,
       webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag,
       all_project_members_authorized,gitlab_acl_authorized,gitlab_acl_checked_at
     ) VALUES($1,$2,$3,'gitlab_project','synthetic/design-system',
       decode(repeat('00',32),'hex'),decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'),
       true,true,clock_timestamp())`,
    [sourceId, f.org, f.project],
  );
  const providerSession = await f.session();
  const providerPrincipal = {
    organizationId: f.org,
    projectId: f.project,
    subjectId: f.subject,
    sessionId: providerSession.id,
    sourcePublisher: false,
    scopes: ['context:read', 'context:publish'] as const,
  };
  const draftId = '20000000-0000-0000-0000-000000000002';
  await f.owner.query(
    `INSERT INTO app.records(organization_id,project_id,id,kind,current_version,state,audience,
       expires_at,created_by)
     VALUES($1,$2,$3,'component_contract',1,'proposed','project',
       clock_timestamp()+interval '1 day',$4)`,
    [f.org, f.project, draftId, f.subject],
  );
  await f.owner.query(
    `INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,
       paths,state,created_by)
     VALUES($1,$2,$3,1,'Private draft contract','Synthetic unpublished declaration.',$4,'proposed',$5)`,
    [f.org, f.project, draftId, ['packages/design-system/Draft.d.ts'], f.subject],
  );
  await f.owner.query(
    `INSERT INTO app.source_record_lineage(organization_id,project_id,source_id,record_id)
     VALUES($1,$2,$3,$4)`,
    [f.org, f.project, sourceId, draftId],
  );
  const consumerRevisionBeforeDraft = await f.owner.query(
    'SELECT revision FROM app.projects WHERE id=$1',
    [consumers[0]],
  );
  await f.db.transaction(providerPrincipal, async (sql) =>
    sql.query('SELECT app.emit_change($1,$2,$3)', [draftId, 1, 'proposed']),
  );
  const consumerRevisionAfterDraft = await f.owner.query(
    'SELECT revision FROM app.projects WHERE id=$1',
    [consumers[0]],
  );
  const draftConsumerChanges = await f.owner.query(
    'SELECT count(*)::integer AS count FROM app.changes WHERE project_id=$1 AND record_id=$2',
    [consumers[0], draftId],
  );
  expect(consumerRevisionAfterDraft.rows[0]?.revision).toBe(
    consumerRevisionBeforeDraft.rows[0]?.revision,
  );
  expect(draftConsumerChanges.rows[0]?.count).toBe(0);

  await f.owner.query(
    `INSERT INTO app.records(organization_id,project_id,id,kind,current_version,state,audience,
       expires_at,created_by)
     VALUES($1,$2,$3,'component_contract',1,'accepted','consumers',
       clock_timestamp()+interval '1 day',$4)`,
    [f.org, f.project, recordId, f.subject],
  );
  await f.owner.query(
    `INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,
       paths,state,created_by)
     VALUES($1,$2,$3,1,'Shared design component contract',
       'Synthetic source-backed contract for outbox testing.',$4,'accepted',$5)`,
    [f.org, f.project, recordId, ['packages/design-system/Button.d.ts'], f.subject],
  );
  await f.owner.query(
    `INSERT INTO app.source_record_lineage(organization_id,project_id,source_id,record_id)
     VALUES($1,$2,$3,$4)`,
    [f.org, f.project, sourceId, recordId],
  );

  await f.db.transaction(providerPrincipal, async (sql) =>
    sql.query('SELECT app.emit_change($1,$2,$3)', [recordId, 1, 'accepted']),
  );
  const queued = await f.owner.query(
    `SELECT count(*)::integer AS count FROM app.context_change_fanout_outbox
     WHERE project_id=$1 AND record_id=$2`,
    [f.project, recordId],
  );
  expect(queued.rows[0]?.count).toBe(1);

  const consumerSession = await f.session(consumers[0]);
  const consumerPrincipal = {
    organizationId: f.org,
    projectId: consumers[0]!,
    subjectId: f.subject,
    sessionId: consumerSession.id,
    sourcePublisher: false,
    scopes: ['context:read'] as const,
  };
  const lastConsumerSession = await f.session(consumers[99]);
  const lastConsumerPrincipal = {
    ...consumerPrincipal,
    projectId: consumers[99]!,
    sessionId: lastConsumerSession.id,
  };
  api = await buildApp({
    db: f.db,
    publicUrl: 'http://127.0.0.1:3031',
    rateLimit: 10000,
    sessionRateLimit: 10000,
  });
  const consumerSearch = (project: string, token: string) =>
    api!.inject({
      method: 'POST',
      url: `/v1/projects/${project}/search_context`,
      headers: {
        host: '127.0.0.1:3031',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      payload: { query: 'Shared design component contract' },
    });
  const searchBefore = await consumerSearch(consumers[0]!, consumerSession.token);
  expect(searchBefore.statusCode, searchBefore.body).toBe(200);
  expect(searchBefore.json()).toMatchObject({ shared_context_delivery: 'updating', results: [] });
  const before = await f.db.transaction(consumerPrincipal, async (sql) =>
    sql.query(
      `SELECT app.project_shared_context_delivery() AS delivery,
        app.can_read_project($1,'consumers','accepted','component_contract',false,false,$2) AS can_read,
        EXISTS (SELECT 1 FROM app.records WHERE id=$2) AS record_visible`,
      [f.project, recordId],
    ),
  );
  expect(before.rows[0]).toEqual({ delivery: 'updating', can_read: false, record_visible: false });

  await f.owner.query('GRANT context_worker TO postgres');
  await f.owner.query(
    `INSERT INTO app.worker_project_bindings(login_role,organization_id,project_id)
     VALUES('postgres',$1,$2)`,
    [f.org, f.project],
  );
  await f.owner.query('SET ROLE context_worker');
  try {
    const backlogBefore = await f.owner.query(
      'SELECT * FROM app.worker_context_fanout_backlog($1)',
      [f.project],
    );
    expect(backlogBefore.rows[0]).toMatchObject({ pending_events: 1, backlog_capped: false });
    const firstBatch = await f.owner.query(
      'SELECT app.worker_dispatch_context_fanout($1,$2,$3) AS dispatched',
      [f.project, 5, 50],
    );
    expect(firstBatch.rows[0]?.dispatched).toBe(50);
  } finally {
    await f.owner.query('RESET ROLE');
  }

  const afterFirstBatch = await f.db.transaction(consumerPrincipal, async (sql) =>
    sql.query(
      `SELECT app.project_shared_context_delivery() AS delivery,
        app.can_read_project($1,'consumers','accepted','component_contract',false,false,$2) AS can_read,
        EXISTS (SELECT 1 FROM app.records WHERE id=$2) AS record_visible`,
      [f.project, recordId],
    ),
  );
  expect(afterFirstBatch.rows[0]).toEqual({
    delivery: 'current',
    can_read: true,
    record_visible: true,
  });
  const searchAfterFirstBatch = await consumerSearch(consumers[0]!, consumerSession.token);
  expect(searchAfterFirstBatch.statusCode).toBe(200);
  expect(searchAfterFirstBatch.json()).toMatchObject({
    shared_context_delivery: 'current',
    results: [expect.objectContaining({ id: recordId })],
  });
  const searchLastConsumerBeforeDelivery = await consumerSearch(
    consumers[99]!,
    lastConsumerSession.token,
  );
  expect(searchLastConsumerBeforeDelivery.statusCode).toBe(200);
  expect(searchLastConsumerBeforeDelivery.json()).toMatchObject({
    shared_context_delivery: 'updating',
    results: [],
  });
  const lastConsumerState = await f.db.transaction(lastConsumerPrincipal, async (sql) =>
    sql.query(
      `SELECT app.project_shared_context_delivery() AS delivery,
        app.can_read_project($1,'consumers','accepted','component_contract',false,false,$2) AS can_read,
        EXISTS (SELECT 1 FROM app.records WHERE id=$2) AS record_visible`,
      [f.project, recordId],
    ),
  );
  expect(lastConsumerState.rows[0]).toEqual({
    delivery: 'updating',
    can_read: false,
    record_visible: false,
  });
  const remainingQueue = await f.owner.query(
    'SELECT last_consumer_project_id FROM app.context_change_fanout_outbox WHERE record_id=$1',
    [recordId],
  );
  expect(remainingQueue.rows[0]?.last_consumer_project_id).toBe(consumers[49]);

  await f.owner.query('SET ROLE context_worker');
  try {
    const secondBatch = await f.owner.query(
      'SELECT app.worker_dispatch_context_fanout($1,$2,$3) AS dispatched',
      [f.project, 5, 50],
    );
    expect(secondBatch.rows[0]?.dispatched).toBe(50);
  } finally {
    await f.owner.query('RESET ROLE');
  }
  const done = await f.owner.query(
    'SELECT count(*)::integer AS count FROM app.context_change_fanout_outbox WHERE record_id=$1',
    [recordId],
  );
  expect(done.rows[0]?.count).toBe(0);
  const searchAfterSecondBatch = await consumerSearch(consumers[99]!, lastConsumerSession.token);
  expect(searchAfterSecondBatch.statusCode).toBe(200);
  expect(searchAfterSecondBatch.json()).toMatchObject({
    shared_context_delivery: 'current',
    results: [expect.objectContaining({ id: recordId })],
  });
  const privileges = await f.owner.query(
    `SELECT has_function_privilege('context_app',
       'app.worker_dispatch_context_fanout(uuid,integer,integer)','EXECUTE') AS app_can_dispatch,
      has_function_privilege('context_worker',
       'app.worker_dispatch_context_fanout(uuid,integer,integer)','EXECUTE') AS worker_can_dispatch,
      has_function_privilege('context_app',
       'app.worker_context_fanout_backlog(uuid)','EXECUTE') AS app_can_read_backlog,
      has_function_privilege('context_worker',
       'app.worker_context_fanout_backlog(uuid)','EXECUTE') AS worker_can_read_backlog`,
  );
  expect(privileges.rows[0]).toEqual({
    app_can_dispatch: false,
    worker_can_dispatch: true,
    app_can_read_backlog: false,
    worker_can_read_backlog: true,
  });
});
