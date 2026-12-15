import type { Sql } from '../packages/storage/src/index.js';
import { assertSafe } from '../packages/security/src/index.js';

/** Owner-only projection, executed inside the collector's read-only transaction.
 * Select explicit metadata fields: never credentials, hashes or context bodies.
 */
export async function collectAdminSnapshot(sql: Sql, organization: string) {
  const rows = async (query: string) => (await sql.query(query, [organization])).rows;
  const organizationRows = await rows(
    'SELECT id,name,EXISTS (SELECT 1 FROM app.project_memory_retention WHERE organization_id=$1) AS retained FROM app.organizations WHERE id=$1',
  );
  if (!organizationRows.length) throw new Error('Organization not found');
  const projects = await rows(
    'SELECT id,name,share_contracts,share_agent_contracts,share_reusable_context FROM app.projects WHERE organization_id=$1 ORDER BY name,id LIMIT 101',
  );
  const records = await rows(`SELECT r.id,r.project_id,r.kind,r.state,r.audience,r.current_version,
    CASE WHEN eligibility.readable THEN v.title END AS title,eligibility.readable,v.created_by,v.created_at
    FROM app.records r LEFT JOIN app.record_versions v ON v.record_id=r.id AND v.project_id=r.project_id AND v.organization_id=r.organization_id AND v.version=r.current_version
    CROSS JOIN LATERAL (SELECT app.operator_memory_eligible(r,v) AS readable) eligibility
    WHERE r.organization_id=$1 ORDER BY v.created_at DESC NULLS LAST,r.id LIMIT 401`);
  const dependencies = await rows(
    'SELECT consumer_project_id,provider_project_id FROM app.dependencies WHERE organization_id=$1 ORDER BY consumer_project_id,provider_project_id LIMIT 501',
  );
  const users =
    await rows(`SELECT u.id,u.disabled,p.display_name,p.username,p.identity_provider,p.provider_host,p.provider_user_id,p.updated_at AS profile_updated_at,
    (SELECT count(DISTINCT a.project_id)::int FROM app.activity_events a WHERE a.organization_id=u.organization_id AND a.subject_id=u.id AND a.outcome='ok') AS observed_projects,
    (SELECT count(*)::int FROM app.records r WHERE r.organization_id=u.organization_id AND r.created_by=u.id AND r.state NOT IN ('revoked','superseded')) AS published_records,
    (SELECT max(a.created_at) FROM app.activity_events a WHERE a.organization_id=u.organization_id AND a.subject_id=u.id) AS last_activity_at,
    ARRAY(SELECT DISTINCT x.gitlab_user_id::text FROM app.source_gitlab_subjects x JOIN app.source_registry s ON s.id=x.source_id AND s.organization_id=x.organization_id WHERE x.organization_id=u.organization_id AND x.subject_id=u.id AND s.state='registered' AND s.gitlab_acl_authorized AND s.gitlab_acl_checked_at>clock_timestamp()-interval '15 minutes' ORDER BY x.gitlab_user_id::text) AS mapped_gitlab_ids
    FROM app.subjects u LEFT JOIN app.operator_subject_profiles p ON p.organization_id=u.organization_id AND p.subject_id=u.id
    WHERE u.organization_id=$1 ORDER BY p.display_name NULLS LAST,u.id LIMIT 201`);
  const memberships = await rows(
    'SELECT project_id,subject_id,role FROM app.memberships WHERE organization_id=$1 ORDER BY project_id,subject_id LIMIT 1001',
  );
  const sessions =
    await rows(`SELECT s.id,s.project_id,s.subject_id,s.created_at,s.expires_at,s.revoked_at,s.scopes,s.source_publisher,s.organization_credential_id,
    (s.oidc_issuer IS NOT NULL) AS oidc,m.role,
    min(a.created_at) AS first_seen,max(a.created_at) AS last_seen,
    (array_agg(a.client_family ORDER BY a.created_at DESC) FILTER(WHERE a.operation='mcp.initialize'))[1] AS client_family
    FROM app.sessions s LEFT JOIN app.activity_events a ON a.session_id=s.id AND a.organization_id=s.organization_id
    LEFT JOIN app.memberships m ON m.project_id=s.project_id AND m.subject_id=s.subject_id AND m.organization_id=s.organization_id
    WHERE s.organization_id=$1 GROUP BY s.id,m.role ORDER BY last_seen DESC NULLS LAST,s.id LIMIT 201`);
  const credentials =
    await rows(`SELECT c.id,c.label AS name,c.subject_id,c.created_at,c.expires_at,c.renew_until,c.revoked_at,c.scopes,m.include_future_projects,
    COALESCE((SELECT jsonb_agg(x) FROM (SELECT a.client_family,count(*)::int AS calls,min(a.created_at) AS first_seen,max(a.created_at) AS last_seen FROM app.organization_activity_events a WHERE a.credential_id=c.id GROUP BY a.client_family) x),'[]'::jsonb) AS connections,
    COALESCE((SELECT jsonb_agg(x) FROM (SELECT p.id,p.name,count(a.id)::int AS calls,max(a.created_at) AS last_seen FROM app.sessions s JOIN app.projects p ON p.id=s.project_id LEFT JOIN app.activity_events a ON a.session_id=s.id AND a.organization_id=c.organization_id WHERE s.organization_credential_id=c.id GROUP BY p.id,p.name) x),'[]'::jsonb) AS projects
    FROM app.organization_credentials c JOIN app.organization_memberships m USING(organization_id,subject_id)
    WHERE c.organization_id=$1 ORDER BY c.created_at DESC,c.id LIMIT 201`);
  const work_leases =
    await rows(`SELECT l.id,l.project_id,l.session_id,l.paths,l.version,l.expires_at,l.finished_at,t.created_at
    FROM app.work_leases l LEFT JOIN app.lifecycle_tasks t ON t.lease_id=l.id AND t.organization_id=l.organization_id AND t.project_id=l.project_id
    WHERE l.organization_id=$1 AND NOT EXISTS (
      SELECT 1 FROM app.projects p WHERE p.id=l.project_id AND p.workspace_repository IS NOT NULL
    ) AND l.expires_at>clock_timestamp()-interval '1 day'
    ORDER BY l.expires_at DESC,l.id LIMIT 101`);
  const events =
    await rows(`SELECT id,project_id,subject_id,session_id,operation,transport,outcome,client_family,input_bytes,output_bytes,duration_ms,records,created_at
    FROM app.activity_events a WHERE organization_id=$1 AND NOT EXISTS (
      SELECT 1 FROM app.projects p WHERE p.id=a.project_id AND p.workspace_repository IS NOT NULL
    ) ORDER BY created_at DESC,id LIMIT 201`);
  const totals = await rows(`SELECT count(*)::int AS requests,
    count(*) FILTER(WHERE outcome<>'ok')::int AS failures,
    coalesce(sum(input_bytes) FILTER(WHERE operation IN ('propose_context','complete_task') AND outcome='ok' AND jsonb_array_length(records)>0),0)::text AS published_bytes,
    coalesce(sum(output_bytes) FILTER(WHERE operation IN ('read_context','get_context','search_context','start_task','context_hook.prompt','context_hook.before_edit') AND outcome='ok'),0)::text AS retrieved_bytes
    FROM app.activity_events WHERE organization_id=$1 AND created_at>clock_timestamp()-interval '24 hours'`);
  const memoryTotals = await rows(`SELECT r.project_id,
    count(*) FILTER (WHERE r.state IN ('proposed','accepted') AND r.expires_at>now())::int AS active,
    count(*) FILTER (WHERE r.state='proposed' AND r.expires_at>now())::int AS proposed,
    count(*) FILTER (WHERE first_version.created_at>now()-interval '7 days')::int AS added_week,
    max(first_version.created_at) AS last_added
    FROM app.records r LEFT JOIN app.record_versions first_version
    ON first_version.organization_id=r.organization_id AND first_version.project_id=r.project_id
      AND first_version.record_id=r.id AND first_version.version=1
    WHERE r.organization_id=$1 GROUP BY r.project_id ORDER BY r.project_id LIMIT 101`);
  // Aggregate only currently operator-readable records. Keep all entity hashes,
  // raw paths, feedback, and inferred cross-project labels out of the snapshot.
  const knowledge = await rows(`WITH eligible AS MATERIALIZED (
      SELECT r.project_id,r.id,r.current_version,r.state,r.kind,least(r.expires_at,v.valid_until) AS expires_at,
        cardinality(v.paths)>0 AS structured
      FROM app.records r JOIN app.record_versions v ON v.record_id=r.id AND v.version=r.current_version
      WHERE r.organization_id=$1 AND app.operator_memory_eligible(r,v)
    ), signals AS (
      SELECT e.project_id,i.record_id,i.entity_kind,
        count(*) OVER (PARTITION BY e.project_id,i.entity_kind,i.entity_hash) AS frequency
      FROM eligible e JOIN app.knowledge_index_edges i
        ON i.record_id=e.id AND i.version=e.current_version AND i.project_id=e.project_id
      WHERE i.organization_id=$1
    ), grouped AS (
      SELECT record_id,bool_or(entity_kind='path') AS path,
        bool_or(entity_kind<>'concept' AND frequency BETWEEN 2 AND 32) AS linked
      FROM signals GROUP BY record_id
    ) SELECT e.project_id,count(*)::int AS eligible,
      count(g.record_id)::int AS indexed,count(*) FILTER(WHERE g.linked)::int AS linked,
      count(*) FILTER(WHERE g.path)::int AS mapped,
      count(*) FILTER(WHERE e.structured)::int AS structured,
      count(*) FILTER(WHERE e.state='accepted')::int AS accepted,
      count(*) FILTER(WHERE e.kind IN ('api_contract','component_contract'))::int AS contracts,
      count(*) FILTER(WHERE e.kind='decision')::int AS decisions,
      count(*) FILTER(WHERE e.expires_at<now()+interval '7 days')::int AS expiring
    FROM eligible e LEFT JOIN grouped g ON g.record_id=e.id
    GROUP BY e.project_id ORDER BY e.project_id LIMIT 101`);
  // Match the active operator queue without returning any onboarding details.
  const reviews = await rows(`WITH active AS (
      SELECT r.state,r.username,r.approval FROM app.access_requests r
      WHERE r.organization_id=$1 AND r.expires_at>clock_timestamp()
      ORDER BY r.created_at DESC LIMIT 100
    ) SELECT count(*)::int AS projects,
      count(*) FILTER (WHERE p.workspace_created_at+interval '720 hours'<=statement_timestamp())::int AS overdue,
      (SELECT count(*)::int FROM active a WHERE a.state='pending' OR
        (a.state='approved' AND a.approval->>'subject_id' IS NULL
         AND lower(a.approval->>'username')=lower(a.username)
         AND EXISTS (SELECT 1 FROM app.operator_subject_profiles x WHERE x.organization_id=$1
           AND x.identity_provider='local' AND lower(x.username)=lower(a.username)))) AS access
    FROM app.projects p WHERE p.organization_id=$1 AND p.workspace_repository IS NOT NULL
      AND p.workspace_decision IS NULL`);
  const ticketTotals = await rows(`SELECT
    count(*) FILTER (WHERE resolution_seq IS NULL)::int AS open,
    count(*) FILTER (WHERE resolution_seq IS NOT NULL)::int AS resolved,
    coalesce(sum(revision),0)::int AS events
    FROM app.ticket_threads WHERE organization_id=$1 AND sealed AND NOT disabled`);
  // Titles are content-derived labels. Operator directory usernames are a
  // separate, explicitly approved identity surface, never agent memory content.
  for (const record of records) {
    if (typeof record.title !== 'string') continue;
    try {
      await assertSafe({ title: record.title });
    } catch {
      record.title = 'Title withheld by content policy';
      record.readable = false;
    }
  }
  return {
    generated_at: new Date().toISOString(),
    coverage: { records_truncated: records.length > 400, events_truncated: events.length > 200 },
    organization_id: organization,
    organization_name: organizationRows[0]!.name,
    window_hours: 24,
    totals: totals[0],
    memory_totals: memoryTotals.slice(0, 100),
    knowledge_coverage: knowledge.slice(0, 100),
    ticket_totals: ticketTotals[0],
    review_counts: reviews[0],
    project_memory_retained: organizationRows[0]?.retained === true,
    projects: projects.slice(0, 100),
    records: records.slice(0, 400),
    dependencies: dependencies.slice(0, 500),
    users: users.slice(0, 200),
    memberships: memberships.slice(0, 1000),
    sessions: sessions.slice(0, 200),
    credentials: credentials.slice(0, 200),
    work_leases: work_leases.slice(0, 100),
    events: events.slice(0, 200),
    connection_metadata: {
      network_address: 'not_collected',
      device: 'not_collected',
      identity: 'operator_directory_not_attested',
    },
    truncated:
      credentials.length > 200 ||
      projects.length > 100 ||
      memoryTotals.length > 100 ||
      knowledge.length > 100 ||
      records.length > 400 ||
      dependencies.length > 500 ||
      users.length > 200 ||
      memberships.length > 1000 ||
      sessions.length > 200 ||
      work_leases.length > 100 ||
      events.length > 200,
  };
}
