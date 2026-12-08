ALTER TABLE app.sessions
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT clock_timestamp();

CREATE INDEX sessions_project_created
  ON app.sessions(project_id,created_at DESC,id DESC);

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.schema_migrations WHERE name='033_session_creation_time')
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.rate_limit_buckets') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='sessions' AND column_name='created_at'
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='feed_cursors' AND column_name='last_record_id'
    )
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
