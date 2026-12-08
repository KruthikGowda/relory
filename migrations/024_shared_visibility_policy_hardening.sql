CREATE FUNCTION app.project_contract_sharing_enabled_for_review() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT COALESCE((
    SELECT p.share_contracts FROM app.projects p
    WHERE p.id=app.active_project() AND p.organization_id=app.active_org()
      AND app.live_session('context:review')
  ),false);
$$;
REVOKE ALL ON FUNCTION app.project_contract_sharing_enabled_for_review() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.project_contract_sharing_enabled_for_review() TO context_app;

CREATE FUNCTION app.project_reusable_sharing_enabled_for_review() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT COALESCE((
    SELECT p.share_reusable_context FROM app.projects p
    WHERE p.id=app.active_project() AND p.organization_id=app.active_org()
      AND app.live_session('context:review')
  ),false);
$$;
REVOKE ALL ON FUNCTION app.project_reusable_sharing_enabled_for_review() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.project_reusable_sharing_enabled_for_review() TO context_app;

DROP POLICY record_read ON app.records;
DROP FUNCTION app.can_read_project(uuid,text,text);
CREATE FUNCTION app.can_read_project(
  owner_project uuid,record_audience text,record_state text,record_kind text,reusable_requested boolean
) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.live_session('context:read') AND (
    owner_project=app.active_project() OR (
      record_audience='consumers' AND record_state='accepted' AND EXISTS (
        SELECT 1 FROM app.dependencies d JOIN app.projects p ON p.id=d.provider_project_id
        WHERE d.organization_id=app.active_org() AND d.consumer_project_id=app.active_project()
          AND d.provider_project_id=owner_project AND (
            (record_kind IN ('api_contract','component_contract') AND p.share_contracts)
            OR (record_kind IN ('decision','convention') AND reusable_requested
              AND p.share_reusable_context)
          )
      )
    )
  );
$$;
REVOKE ALL ON FUNCTION app.can_read_project(uuid,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_read_project(uuid,text,text,text,boolean) TO context_app;

CREATE POLICY record_read ON app.records FOR SELECT USING (
  organization_id=app.active_org() AND expires_at>clock_timestamp()
  AND app.can_read_project(project_id,audience,state,kind,reusable_requested)
  AND app.source_record_visible(id)
);

DROP POLICY record_update ON app.records;
CREATE POLICY record_update ON app.records FOR UPDATE USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND (app.live_session('context:publish') OR app.live_session('context:review'))
) WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND (
    (state='proposed' AND audience='project' AND app.live_session('context:publish'))
    OR (app.live_session('context:review') AND audience='project')
    OR (
      state='accepted' AND audience='consumers' AND (
        (kind IN ('api_contract','component_contract')
          AND app.project_contract_sharing_enabled_for_review())
        OR (kind IN ('decision','convention') AND reusable_requested
          AND app.project_reusable_sharing_enabled_for_review())
        OR (kind IN ('api_contract','component_contract')
          AND app.can_auto_accept_source_record(id))
        OR (kind IN ('decision','convention') AND app.can_auto_accept_reusable_record(id))
      )
    )
  )
);
