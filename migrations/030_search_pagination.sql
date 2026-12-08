ALTER TABLE app.feed_cursors
  ADD COLUMN cursor_kind text NOT NULL DEFAULT 'changes'
    CHECK (cursor_kind IN ('changes','search')),
  ADD COLUMN query_hash text,
  ADD COLUMN last_title_match boolean,
  ADD COLUMN last_rank real,
  ADD COLUMN last_record_id uuid,
  ADD CONSTRAINT search_cursor_state_check CHECK (
    cursor_kind='changes' OR (
      query_hash ~ '^[a-f0-9]{64}$' AND last_title_match IS NOT NULL
      AND last_rank IS NOT NULL AND last_record_id IS NOT NULL
    )
  );

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.schema_migrations WHERE name='030_search_pagination')
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.rate_limit_buckets') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='feed_cursors' AND column_name='last_record_id'
    )
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
