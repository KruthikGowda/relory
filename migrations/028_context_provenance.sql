CREATE FUNCTION app.context_provenance(requested_record uuid)
RETURNS TABLE (
  provider_project_id uuid,
  source_backed boolean,
  source_ref text,
  source_path text,
  source_commit_sha text,
  source_content_sha256 text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog
AS $$
  SELECT r.project_id,
    (l.record_id IS NOT NULL),
    s.source_ref,
    l.source_path,
    l.source_commit_sha,
    l.source_content_sha256
  FROM app.records r
  LEFT JOIN app.source_record_lineage l
    ON l.organization_id=r.organization_id AND l.project_id=r.project_id AND l.record_id=r.id
  LEFT JOIN app.source_registry s
    ON s.organization_id=l.organization_id AND s.project_id=l.project_id AND s.id=l.source_id
  WHERE r.id=requested_record AND r.organization_id=app.active_org()
    AND r.expires_at>clock_timestamp() AND r.state NOT IN ('revoked','superseded')
    AND app.live_session('context:read')
    AND app.can_read_project(r.project_id,r.audience,r.state,r.kind,r.reusable_requested)
    AND app.source_record_visible(r.id)
$$;
REVOKE ALL ON FUNCTION app.context_provenance(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.context_provenance(uuid) TO context_app;
