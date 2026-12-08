-- Narrow candidates through text indexes before checking version history and ACLs.
-- Exact readable matches still suppress concept fallback. No grants are widened.
CREATE INDEX record_search_reference ON app.record_versions USING gin (
  to_tsvector('simple',lower(coalesce(declared_repository_ref,'') || ' ' ||
    coalesce(declared_branch,'') || ' ' || coalesce(declared_commit_sha,'') || ' ' ||
    coalesce(declared_migration_id,'')))
);

CREATE OR REPLACE FUNCTION app.search_record_ids(
  search_query text, as_of_time timestamptz, concept_query text,
  search_kinds text[], search_paths text[]
)
RETURNS TABLE(record_id uuid,version integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  phase integer;
  code_query tsquery;
  prose_query tsquery;
  reference_query tsquery;
  projects uuid[];
BEGIN
  IF NOT app.live_session('context:read') THEN RETURN; END IF;
  projects := app.search_project_ids();
  FOR phase IN 0..1 LOOP
    IF phase=0 THEN
      code_query := plainto_tsquery('simple',lower(search_query));
      prose_query := plainto_tsquery('english',search_query);
      reference_query := code_query;
    ELSE
      IF concept_query IS NULL OR concept_query='' THEN RETURN; END IF;
      code_query := to_tsquery('simple',concept_query);
      prose_query := to_tsquery('english',concept_query);
      reference_query := NULL;
    END IF;
    RETURN QUERY
    WITH candidates AS MATERIALIZED (
      SELECT DISTINCT v.record_id
      FROM app.record_versions v
      WHERE v.organization_id=app.active_org()
        AND v.project_id=ANY(projects)
        AND v.valid_from<=as_of_time
        AND (v.valid_until IS NULL OR v.valid_until>as_of_time)
        AND (v.search_vector_code @@ code_query
          OR v.search_vector @@ prose_query
          OR to_tsvector('simple',lower(coalesce(v.declared_repository_ref,'') || ' ' ||
            coalesce(v.declared_branch,'') || ' ' || coalesce(v.declared_commit_sha,'') || ' ' ||
            coalesce(v.declared_migration_id,''))) @@ reference_query)
    )
    SELECT v.record_id,v.version
    FROM candidates c
    JOIN app.records r ON r.id=c.record_id
    CROSS JOIN LATERAL (
      SELECT stored.record_id,stored.version,stored.search_vector,stored.search_vector_code,
        stored.declared_repository_ref,stored.declared_branch,
        stored.declared_commit_sha,stored.declared_migration_id
      FROM app.record_versions stored
      WHERE stored.record_id=r.id
        AND stored.organization_id=r.organization_id AND stored.project_id=r.project_id
        AND stored.valid_from<=as_of_time
        AND (stored.valid_until IS NULL OR stored.valid_until>as_of_time)
        AND (stored.version=r.current_version OR stored.project_id=app.active_project())
        AND (search_paths IS NULL OR cardinality(search_paths)=0 OR EXISTS (
          SELECT 1 FROM unnest(stored.paths) owned(path)
          CROSS JOIN unnest(search_paths) requested(path)
          WHERE owned.path=requested.path
            OR left(owned.path,length(requested.path)+1)=requested.path || '/'
            OR left(requested.path,length(owned.path)+1)=owned.path || '/'
        ))
      ORDER BY stored.valid_from DESC,stored.version DESC LIMIT 1
    ) v
    WHERE r.organization_id=app.active_org() AND r.project_id=ANY(projects)
      AND r.state NOT IN ('revoked','superseded')
      AND r.expires_at>clock_timestamp()
      AND app.live_session('context:read')
      AND app.can_read_project(
        r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted,r.id
      )
      AND app.source_record_visible(r.id)
      AND (search_kinds IS NULL OR r.kind=ANY(search_kinds))
      AND (v.search_vector_code @@ code_query OR v.search_vector @@ prose_query
        OR to_tsvector('simple',lower(coalesce(v.declared_repository_ref,'') || ' ' ||
          coalesce(v.declared_branch,'') || ' ' || coalesce(v.declared_commit_sha,'') || ' ' ||
          coalesce(v.declared_migration_id,''))) @@ reference_query);
    -- RETURN QUERY sets FOUND from rows actually authorized and returned.
    -- Denied, expired or stale exact candidates must not suppress safe fallback.
    IF FOUND THEN RETURN; END IF;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION app.search_record_ids(text,timestamptz,text,text[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_record_ids(text,timestamptz,text,text[],text[]) TO context_app;

CREATE FUNCTION app.health_ready_062() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_061()
 AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='062_indexed_temporal_search')
 AND to_regclass('app.record_search_reference') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.health_ready_062() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_062() TO context_app;
