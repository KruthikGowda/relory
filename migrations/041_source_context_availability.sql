CREATE FUNCTION app.project_source_context_access() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE
    WHEN NOT app.live_session('context:read') THEN 'unavailable'
    WHEN NOT EXISTS (
      SELECT 1 FROM app.source_registry s
      WHERE s.organization_id=app.active_org()
        AND s.project_id=ANY(app.search_project_ids())
        AND s.source_type='gitlab_project' AND s.state='registered'
    ) THEN 'not_configured'
    WHEN EXISTS (
      SELECT 1 FROM app.source_registry s
      WHERE s.organization_id=app.active_org()
        AND s.project_id=ANY(app.search_project_ids())
        AND s.source_type='gitlab_project' AND s.state='registered'
        AND (NOT s.all_project_members_authorized OR NOT s.gitlab_acl_authorized
          OR s.gitlab_acl_checked_at IS NULL
          OR s.gitlab_acl_checked_at<=clock_timestamp()-interval '15 minutes')
    ) THEN 'withheld_by_authorization_check'
    ELSE 'available'
  END;
$$;
REVOKE ALL ON FUNCTION app.project_source_context_access() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.project_source_context_access() TO context_app;

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.schema_migrations WHERE name='041_source_context_availability')
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.rate_limit_buckets') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND to_regprocedure('app.project_source_context_access()') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='feed_cursors' AND column_name='last_created_at'
    )
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
