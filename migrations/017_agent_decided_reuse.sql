ALTER TABLE app.projects ADD COLUMN share_reusable_context boolean NOT NULL DEFAULT false;
ALTER TABLE app.records ADD COLUMN reusable_requested boolean NOT NULL DEFAULT false;

CREATE FUNCTION app.project_reusable_sharing_enabled() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT COALESCE((
    SELECT p.share_reusable_context FROM app.projects p
    WHERE p.id=app.active_project() AND p.organization_id=app.active_org()
      AND app.live_session('context:publish')
  ),false);
$$;
REVOKE ALL ON FUNCTION app.project_reusable_sharing_enabled() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.project_reusable_sharing_enabled() TO context_app;

CREATE FUNCTION app.can_auto_accept_reusable_record(requested_record uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.live_session('context:publish') AND app.project_reusable_sharing_enabled()
    AND EXISTS (
      SELECT 1 FROM app.records r
      WHERE r.id=requested_record AND r.organization_id=app.active_org()
        AND r.project_id=app.active_project()
        AND r.created_by=nullif(current_setting('app.subject_id',true),'')::uuid
        AND r.state IN ('proposed','accepted') AND r.audience IN ('project','consumers')
        AND r.reusable_requested
        AND r.kind IN ('decision','convention') AND r.expires_at>clock_timestamp()
    )
    AND NOT EXISTS (SELECT 1 FROM app.source_record_lineage l
      WHERE l.record_id=requested_record AND l.organization_id=app.active_org()
        AND l.project_id=app.active_project());
$$;
REVOKE ALL ON FUNCTION app.can_auto_accept_reusable_record(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_auto_accept_reusable_record(uuid) TO context_app;

DROP POLICY record_update ON app.records;
CREATE POLICY record_update ON app.records FOR UPDATE USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND (app.live_session('context:publish') OR app.live_session('context:review'))
) WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND ((state='proposed' AND audience='project' AND app.live_session('context:publish'))
    OR app.live_session('context:review')
    OR (state='accepted' AND audience='consumers'
      AND (app.can_auto_accept_source_record(id) OR app.can_auto_accept_reusable_record(id))))
);

CREATE POLICY version_reusable_auto_accept_update ON app.record_versions FOR UPDATE USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND app.can_auto_accept_reusable_record(record_id)
  AND version=(SELECT r.current_version FROM app.records r WHERE r.id=record_id)
) WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND state='accepted' AND app.can_auto_accept_reusable_record(record_id)
);

CREATE OR REPLACE FUNCTION app.can_read_project(owner_project uuid, audience text, state text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.live_session('context:read') AND (
    owner_project=app.active_project() OR (
      audience='consumers' AND state='accepted' AND EXISTS (
        SELECT 1 FROM app.dependencies d JOIN app.projects p ON p.id=d.provider_project_id
        WHERE d.organization_id=app.active_org() AND d.consumer_project_id=app.active_project()
          AND d.provider_project_id=owner_project AND (p.share_contracts OR p.share_reusable_context)
      )
    )
  );
$$;
REVOKE ALL ON FUNCTION app.can_read_project(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_read_project(uuid,text,text) TO context_app;

CREATE OR REPLACE FUNCTION app.feed_epoch() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT md5(COALESCE(string_agg(
    p.id::text || ':' || p.auth_epoch::text || ':' || p.share_contracts::text || ':' || p.share_reusable_context::text,
    ',' ORDER BY p.id),''))
  FROM app.projects p WHERE p.id=app.active_project() OR p.id IN (
    SELECT d.provider_project_id FROM app.dependencies d
    WHERE d.organization_id=app.active_org() AND d.consumer_project_id=app.active_project()
  );
$$;

ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','project.reusable.set',
  'session.create','session.revoke','source.register','source.disable','source.credential.set',
  'source.credential.clear','worker.bind','worker.unbind','retention.purge','deletion.replay',
  'deletion.import'
));
