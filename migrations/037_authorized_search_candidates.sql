CREATE FUNCTION app.search_record_ids(search_query text)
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
    );
$$;
REVOKE ALL ON FUNCTION app.search_record_ids(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_record_ids(text) TO context_app;
