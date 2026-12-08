CREATE FUNCTION app.search_record_ids(
  search_query text,as_of_time timestamptz,concept_query text,search_kinds text[],search_paths text[]
)
RETURNS TABLE(record_id uuid,version integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH eligible_versions AS MATERIALIZED (
    SELECT DISTINCT ON (v.record_id) v.record_id,v.version,v.search_vector,v.paths,r.kind,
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
      AND (search_kinds IS NULL OR r.kind=ANY(search_kinds))
      AND (search_paths IS NULL OR cardinality(search_paths)=0 OR EXISTS (
        SELECT 1 FROM unnest(v.paths) stored(path)
        CROSS JOIN unnest(search_paths) requested(path)
        WHERE stored.path=requested.path
          OR left(stored.path,length(requested.path)+1)=requested.path || '/'
          OR left(requested.path,length(stored.path)+1)=stored.path || '/'
      ))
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
    OR (concept_query<>'' AND (
      v.search_vector_code @@ to_tsquery('simple',concept_query)
      OR v.search_vector @@ to_tsquery('english',concept_query)
    ) AND NOT EXISTS (
      SELECT 1 FROM eligible_versions exact
      WHERE exact.search_vector_code @@ plainto_tsquery('simple',lower(search_query))
        OR exact.search_vector @@ plainto_tsquery('english',search_query)
        OR to_tsvector('simple',lower(coalesce(exact.declared_repository_ref,'') || ' ' ||
          coalesce(exact.declared_branch,'') || ' ' || coalesce(exact.declared_commit_sha,'') || ' ' ||
          coalesce(exact.declared_migration_id,'')))
          @@ plainto_tsquery('simple',lower(search_query))
    ))
  );
$$;
REVOKE ALL ON FUNCTION app.search_record_ids(text,timestamptz,text,text[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_record_ids(text,timestamptz,text,text[],text[]) TO context_app;

CREATE OR REPLACE FUNCTION app.health_ready_053() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.health_ready_052()
    AND EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='053_concept_expanded_retrieval'
    )
    AND to_regprocedure('app.search_record_ids(text,timestamp with time zone,text,text[],text[])') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.health_ready_053() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_053() TO context_app;
