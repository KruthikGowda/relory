CREATE TABLE app.source_reconciliation_status (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  source_id uuid PRIMARY KEY,
  last_success_at timestamptz NOT NULL,
  last_head_sha text CHECK (last_head_sha IS NULL OR last_head_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  outcome text NOT NULL CHECK (outcome IN ('current','no_default_branch')),
  FOREIGN KEY (organization_id,project_id,source_id)
    REFERENCES app.source_registry(organization_id,project_id,id) ON DELETE CASCADE,
  CHECK ((outcome='current' AND last_head_sha IS NOT NULL)
    OR (outcome='no_default_branch' AND last_head_sha IS NULL))
);
REVOKE ALL ON app.source_reconciliation_status FROM PUBLIC,context_app,context_worker;

CREATE FUNCTION app.worker_record_gitlab_snapshot(
  requested_source uuid,
  requested_head_sha text,
  no_default_branch boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE matched integer;
BEGIN
  IF requested_source IS NULL OR no_default_branch IS NULL
    OR (no_default_branch AND requested_head_sha IS NOT NULL)
    OR (NOT no_default_branch AND (requested_head_sha IS NULL
      OR requested_head_sha !~ '^([0-9a-f]{40}|[0-9a-f]{64})$')) THEN
    RAISE EXCEPTION 'invalid source snapshot';
  END IF;
  INSERT INTO app.source_reconciliation_status(
    organization_id,project_id,source_id,last_success_at,last_head_sha,outcome
  )
  SELECT s.organization_id,s.project_id,s.id,clock_timestamp(),requested_head_sha,
    CASE WHEN no_default_branch THEN 'no_default_branch' ELSE 'current' END
  FROM app.source_registry s
  WHERE s.id=requested_source AND s.source_type='gitlab_project' AND s.state='registered'
    AND s.project_id=app.worker_active_project()
    AND s.all_project_members_authorized AND s.gitlab_acl_authorized
    AND s.gitlab_acl_checked_at>clock_timestamp()-interval '15 minutes'
  ON CONFLICT(source_id) DO UPDATE SET
    last_success_at=EXCLUDED.last_success_at,
    last_head_sha=EXCLUDED.last_head_sha,
    outcome=EXCLUDED.outcome
  WHERE app.source_reconciliation_status.organization_id=EXCLUDED.organization_id
    AND app.source_reconciliation_status.project_id=EXCLUDED.project_id;
  GET DIAGNOSTICS matched=ROW_COUNT;
  RETURN matched=1;
END;
$$;
REVOKE ALL ON FUNCTION app.worker_record_gitlab_snapshot(uuid,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_record_gitlab_snapshot(uuid,text,boolean) TO context_worker;

CREATE FUNCTION app.project_source_reconciliation_status() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH source_set AS MATERIALIZED (
    SELECT s.id,s.project_id,rs.last_success_at
    FROM app.source_registry s
    LEFT JOIN app.source_reconciliation_status rs
      ON rs.source_id=s.id AND rs.organization_id=s.organization_id AND rs.project_id=s.project_id
    WHERE s.organization_id=app.active_org()
      AND s.project_id=ANY(app.search_project_ids())
      AND s.source_type='gitlab_project' AND s.state='registered'
  )
  SELECT CASE
    WHEN NOT app.live_session('context:read') THEN 'unavailable'
    WHEN app.project_source_context_access()='withheld_by_authorization_check' THEN 'withheld'
    WHEN NOT EXISTS (SELECT 1 FROM source_set) THEN 'not_configured'
    WHEN EXISTS (
      SELECT 1 FROM source_set s
      JOIN app.gitlab_deliveries d ON d.source_id=s.id
      WHERE d.received_at>COALESCE(s.last_success_at,'-infinity'::timestamptz)
        AND d.state IN ('pending','processing')
    ) THEN 'updating'
    WHEN EXISTS (
      SELECT 1 FROM source_set s
      JOIN app.gitlab_deliveries d ON d.source_id=s.id
      WHERE d.received_at>COALESCE(s.last_success_at,'-infinity'::timestamptz)
        AND d.state='failed'
    ) THEN 'stale'
    WHEN EXISTS (SELECT 1 FROM source_set WHERE last_success_at IS NULL) THEN 'unverified'
    WHEN EXISTS (
      SELECT 1 FROM source_set
      WHERE last_success_at<=clock_timestamp()-interval '75 minutes'
    ) THEN 'stale'
    ELSE 'current'
  END;
$$;
REVOKE ALL ON FUNCTION app.project_source_reconciliation_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.project_source_reconciliation_status() TO context_app;

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.schema_migrations WHERE name='042_source_reconciliation_status')
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.rate_limit_buckets') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND to_regprocedure('app.project_source_context_access()') IS NOT NULL
    AND to_regprocedure('app.project_source_reconciliation_status()') IS NOT NULL
    AND to_regprocedure('app.worker_record_gitlab_snapshot(uuid,text,boolean)') IS NOT NULL
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
