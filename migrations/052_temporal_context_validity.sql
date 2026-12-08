ALTER TABLE app.record_versions
  ADD COLUMN valid_from timestamptz,
  ADD COLUMN valid_until timestamptz;

WITH timeline AS (
  SELECT record_id,version,created_at,
    lead(created_at) OVER (PARTITION BY record_id ORDER BY version) AS next_created_at
  FROM app.record_versions
)
UPDATE app.record_versions v
SET valid_from=t.created_at,
    valid_until=CASE WHEN t.next_created_at>t.created_at THEN t.next_created_at END
FROM timeline t WHERE v.record_id=t.record_id AND v.version=t.version;

ALTER TABLE app.record_versions
  ALTER COLUMN valid_from SET DEFAULT clock_timestamp(),
  ALTER COLUMN valid_from SET NOT NULL;

ALTER TABLE app.record_versions
  ADD CONSTRAINT record_versions_validity_order
  CHECK (valid_until IS NULL OR valid_until > valid_from);

CREATE INDEX record_versions_validity
  ON app.record_versions(project_id,valid_from,valid_until,record_id,version);

DROP FUNCTION app.search_record_ids(text);

CREATE FUNCTION app.search_record_ids(search_query text, as_of_time timestamptz)
RETURNS TABLE(record_id uuid,version integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH eligible_versions AS MATERIALIZED (
    SELECT DISTINCT ON (v.record_id) v.record_id,v.version,v.search_vector,
      v.search_vector_code,v.declared_repository_ref,v.declared_branch,
      v.declared_commit_sha,v.declared_migration_id
    FROM app.record_versions v
    JOIN app.records r ON r.id=v.record_id
      AND r.organization_id=v.organization_id AND r.project_id=v.project_id
    WHERE v.organization_id=app.active_org()
      AND v.project_id=ANY(app.search_project_ids())
      AND v.valid_from<=as_of_time
      AND (v.valid_until IS NULL OR v.valid_until>as_of_time)
      AND (v.version=r.current_version OR v.project_id=app.active_project())
      AND r.state NOT IN ('revoked','superseded')
      AND r.expires_at>clock_timestamp()
      AND app.live_session('context:read')
      AND app.can_read_project(
        r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted,r.id
      )
      AND app.source_record_visible(r.id)
    ORDER BY v.record_id,v.valid_from DESC,v.version DESC
  )
  SELECT v.record_id,v.version
  FROM eligible_versions v
  WHERE (
    v.search_vector_code @@ plainto_tsquery('simple',lower(search_query))
    OR v.search_vector @@ plainto_tsquery('english',search_query)
    OR to_tsvector('simple',lower(coalesce(v.declared_repository_ref,'') || ' ' ||
      coalesce(v.declared_branch,'') || ' ' || coalesce(v.declared_commit_sha,'') || ' ' ||
      coalesce(v.declared_migration_id,'')))
      @@ plainto_tsquery('simple',lower(search_query))
  );
$$;
REVOKE ALL ON FUNCTION app.search_record_ids(text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_record_ids(text,timestamptz) TO context_app;


ALTER TABLE app.feed_cursors ADD COLUMN as_of timestamptz;

CREATE OR REPLACE FUNCTION app.health_ready_052() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.health_ready_051()
    AND EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='052_temporal_context_validity'
    )
    AND to_regprocedure('app.search_record_ids(text,timestamp with time zone)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='record_versions' AND column_name='valid_from'
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid='app.record_versions'::regclass AND conname='record_versions_validity_order'
    );
$$;
REVOKE ALL ON FUNCTION app.health_ready_052() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_052() TO context_app;
