CREATE FUNCTION app.source_candidate_source(requested_source uuid)
RETURNS TABLE (project_id uuid,source_ref text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  RETURN QUERY
    SELECT s.project_id,s.source_ref FROM app.source_registry s
    WHERE s.id=requested_source AND s.source_type='gitlab_project' AND s.state='registered'
      AND s.organization_id=app.active_org() AND s.project_id=app.active_project()
      AND app.live_session('context:publish')
    FOR SHARE OF s;
END;
$$;
REVOKE ALL ON FUNCTION app.source_candidate_source(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_candidate_source(uuid) TO context_app;
