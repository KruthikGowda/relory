CREATE FUNCTION app.search_project_ids() RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT COALESCE(array_agg(candidate.project_id ORDER BY candidate.project_id),ARRAY[]::uuid[])
  FROM (
    SELECT app.active_project() AS project_id
    WHERE app.live_session('context:read')
    UNION
    SELECT d.provider_project_id
    FROM app.dependencies d
    JOIN app.projects p ON p.id=d.provider_project_id
    WHERE d.organization_id=app.active_org()
      AND d.consumer_project_id=app.active_project()
      AND (p.share_contracts OR p.share_reusable_context)
      AND app.live_session('context:read')
  ) candidate;
$$;
REVOKE ALL ON FUNCTION app.search_project_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_project_ids() TO context_app;
