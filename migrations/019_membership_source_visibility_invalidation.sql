CREATE FUNCTION app.source_record_visible(requested_record uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM app.source_record_lineage l
    LEFT JOIN app.source_registry s ON s.id=l.source_id
      AND s.organization_id=l.organization_id AND s.project_id=l.project_id
    WHERE l.record_id=requested_record AND l.organization_id=app.active_org()
      AND (s.id IS NULL OR s.state<>'registered' OR NOT s.all_project_members_authorized)
  );
$$;
REVOKE ALL ON FUNCTION app.source_record_visible(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_record_visible(uuid) TO context_app;

DROP POLICY record_read ON app.records;
CREATE POLICY record_read ON app.records FOR SELECT USING (
  organization_id=app.active_org() AND expires_at>clock_timestamp()
  AND app.can_read_project(project_id,audience,state) AND app.source_record_visible(id)
);

CREATE OR REPLACE FUNCTION app.feed_epoch() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT md5(COALESCE(string_agg(
    p.id::text || ':' || p.auth_epoch::text || ':' || p.share_contracts::text || ':'
      || p.share_reusable_context::text || ':' || COALESCE((
        SELECT string_agg(s.id::text || ':' || s.state || ':' || s.all_project_members_authorized::text,
          ',' ORDER BY s.id)
        FROM app.source_registry s
        WHERE s.organization_id=p.organization_id AND s.project_id=p.id
          AND s.source_type='gitlab_project'
      ),''),
    ',' ORDER BY p.id),''))
  FROM app.projects p WHERE p.id=app.active_project() OR p.id IN (
    SELECT d.provider_project_id FROM app.dependencies d
    WHERE d.organization_id=app.active_org() AND d.consumer_project_id=app.active_project()
  );
$$;

CREATE FUNCTION app.invalidate_project_source_visibility(
  requested_org uuid,requested_project uuid,affected_subject uuid
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE invalidated integer;
BEGIN
  WITH changed AS (
    UPDATE app.source_registry SET all_project_members_authorized=false,updated_at=clock_timestamp()
    WHERE organization_id=requested_org AND project_id=requested_project
      AND source_type='gitlab_project' AND state='registered'
      AND all_project_members_authorized
    RETURNING id,organization_id,project_id,source_ref
  )
  INSERT INTO app.operator_events(
    organization_id,project_id,subject_id,target_id,operation,details
  )
  SELECT c.organization_id,c.project_id,affected_subject,c.id,'source.visibility.invalidate',
    jsonb_build_object('source_ref',c.source_ref,'reason','project_membership_changed')
  FROM changed c;
  GET DIAGNOSTICS invalidated=ROW_COUNT;
  RETURN invalidated;
END;
$$;
REVOKE ALL ON FUNCTION app.invalidate_project_source_visibility(uuid,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION app.invalidate_source_visibility_on_membership_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    PERFORM app.invalidate_project_source_visibility(NEW.organization_id,NEW.project_id,NEW.subject_id);
  ELSIF TG_OP='DELETE' THEN
    PERFORM app.invalidate_project_source_visibility(OLD.organization_id,OLD.project_id,OLD.subject_id);
  ELSE
    PERFORM app.invalidate_project_source_visibility(OLD.organization_id,OLD.project_id,OLD.subject_id);
    IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
      OR NEW.project_id IS DISTINCT FROM OLD.project_id THEN
      PERFORM app.invalidate_project_source_visibility(NEW.organization_id,NEW.project_id,NEW.subject_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.invalidate_source_visibility_on_membership_change() FROM PUBLIC;

CREATE TRIGGER membership_source_visibility_insert
AFTER INSERT ON app.memberships FOR EACH ROW
EXECUTE FUNCTION app.invalidate_source_visibility_on_membership_change();
CREATE TRIGGER membership_source_visibility_delete
AFTER DELETE ON app.memberships FOR EACH ROW
EXECUTE FUNCTION app.invalidate_source_visibility_on_membership_change();
CREATE TRIGGER membership_source_visibility_scope_update
AFTER UPDATE OF organization_id,project_id,subject_id ON app.memberships FOR EACH ROW
EXECUTE FUNCTION app.invalidate_source_visibility_on_membership_change();

ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','project.reusable.set',
  'session.create','session.revoke','source.register','source.visibility.confirm',
  'source.visibility.invalidate','source.disable','source.credential.set','source.credential.clear',
  'worker.bind','worker.unbind','retention.purge','deletion.replay','deletion.import'
));
