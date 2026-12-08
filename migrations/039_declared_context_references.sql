ALTER TABLE app.record_versions
  ADD COLUMN declared_repository_ref text,
  ADD COLUMN declared_branch text,
  ADD COLUMN declared_commit_sha text,
  ADD COLUMN declared_migration_id text,
  ADD CONSTRAINT record_versions_declared_repository_ref_size
    CHECK (declared_repository_ref IS NULL OR octet_length(declared_repository_ref)<=1024),
  ADD CONSTRAINT record_versions_declared_branch_size
    CHECK (declared_branch IS NULL OR octet_length(declared_branch)<=1024),
  ADD CONSTRAINT record_versions_declared_commit_sha_format
    CHECK (declared_commit_sha IS NULL OR
      (length(declared_commit_sha) IN (40,64) AND declared_commit_sha !~ '[^a-f0-9]')),
  ADD CONSTRAINT record_versions_declared_migration_id_size
    CHECK (declared_migration_id IS NULL OR octet_length(declared_migration_id)<=512);

CREATE INDEX record_search_declared_reference ON app.record_versions USING gin (
  to_tsvector('simple',lower(coalesce(declared_repository_ref,'') || ' ' ||
    coalesce(declared_branch,'') || ' ' || coalesce(declared_commit_sha,'') || ' ' ||
    coalesce(declared_migration_id,'')))
);

CREATE OR REPLACE FUNCTION app.search_record_ids(search_query text)
RETURNS TABLE(record_id uuid,version integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT v.record_id,v.version
  FROM app.record_versions v
  JOIN app.records r ON r.id=v.record_id
    AND r.organization_id=v.organization_id AND r.project_id=v.project_id
    AND r.current_version=v.version
  WHERE v.organization_id=app.active_org()
    AND v.project_id=ANY(app.search_project_ids())
    AND r.state NOT IN ('revoked','superseded')
    AND r.expires_at>clock_timestamp()
    AND app.live_session('context:read')
    AND app.can_read_project(
      r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted
    )
    AND app.source_record_visible(r.id)
    AND (
      v.search_vector_code @@ plainto_tsquery('simple',lower(search_query))
      OR v.search_vector @@ plainto_tsquery('english',search_query)
      OR to_tsvector('simple',lower(coalesce(v.declared_repository_ref,'') || ' ' ||
        coalesce(v.declared_branch,'') || ' ' || coalesce(v.declared_commit_sha,'') || ' ' ||
        coalesce(v.declared_migration_id,'')))
        @@ plainto_tsquery('simple',lower(search_query))
    );
$$;
REVOKE ALL ON FUNCTION app.search_record_ids(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_record_ids(text) TO context_app;

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.schema_migrations WHERE name='039_declared_context_references')
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.rate_limit_buckets') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='records' AND column_name='supersedes_record_id'
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='record_versions'
        AND column_name='declared_commit_sha'
    )
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
