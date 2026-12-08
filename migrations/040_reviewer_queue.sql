ALTER TABLE app.feed_cursors
  ADD COLUMN last_created_at timestamptz;

ALTER TABLE app.feed_cursors
  DROP CONSTRAINT feed_cursors_cursor_kind_check,
  DROP CONSTRAINT search_cursor_state_check,
  ADD CONSTRAINT feed_cursors_cursor_kind_check
    CHECK (cursor_kind IN ('changes','search','review')),
  ADD CONSTRAINT feed_cursor_state_check CHECK (
    (
      cursor_kind='changes' AND query_hash IS NULL AND last_title_match IS NULL
      AND last_rank IS NULL AND last_record_id IS NULL AND last_created_at IS NULL
    ) OR (
      cursor_kind='search' AND query_hash ~ '^[a-f0-9]{64}$'
      AND last_title_match IS NOT NULL AND last_rank IS NOT NULL
      AND last_record_id IS NOT NULL AND last_created_at IS NULL
    ) OR (
      cursor_kind='review' AND query_hash IS NULL AND last_title_match IS NULL
      AND last_rank IS NULL AND last_record_id IS NOT NULL AND last_created_at IS NOT NULL
    )
  );

CREATE INDEX feed_cursors_review_expiry
  ON app.feed_cursors(project_id,expires_at)
  WHERE cursor_kind='review';

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.schema_migrations WHERE name='040_reviewer_queue')
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.rate_limit_buckets') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='feed_cursors' AND column_name='last_created_at'
    )
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
