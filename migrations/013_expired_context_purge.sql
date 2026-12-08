ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','session.create','session.revoke',
  'source.register','source.disable','source.credential.set','source.credential.clear',
  'worker.bind','worker.unbind','retention.purge'
));

CREATE FUNCTION app.purge_expired_context(requested_project uuid, batch_size integer DEFAULT 100)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  affected record;
  destination uuid;
  next_revision bigint;
  purged integer := 0;
  next_version integer;
  redacted_content constant text := 'Context content was removed by the retention policy.';
BEGIN
  IF requested_project IS NULL
    OR requested_project IS DISTINCT FROM app.worker_active_project()
    OR batch_size IS NULL OR batch_size<1 OR batch_size>500 THEN
    RAISE EXCEPTION 'invalid retention bounds' USING ERRCODE='22023';
  END IF;

  PERFORM p.id FROM app.projects p
  WHERE p.id=requested_project OR p.id IN (
    SELECT d.consumer_project_id FROM app.dependencies d
    WHERE d.provider_project_id=requested_project
  )
  ORDER BY p.id FOR UPDATE;

  FOR affected IN
    SELECT r.id,r.organization_id,r.project_id,r.kind,r.current_version,r.created_by
    FROM app.records r
    WHERE r.project_id=requested_project AND r.expires_at<=clock_timestamp()
      AND EXISTS (
        SELECT 1 FROM app.record_versions v
        WHERE v.organization_id=r.organization_id AND v.project_id=r.project_id
          AND v.record_id=r.id AND v.content IS DISTINCT FROM redacted_content
      )
    ORDER BY r.expires_at,r.id
    LIMIT batch_size
    FOR UPDATE OF r SKIP LOCKED
  LOOP
    next_version := affected.current_version+1;

    -- Rewrite every version so expired text and generated search vectors disappear together.
    UPDATE app.record_versions SET
      title='Expired context removed',content=redacted_content,paths='{}',state='revoked'
    WHERE organization_id=affected.organization_id
      AND project_id=affected.project_id AND record_id=affected.id;

    UPDATE app.records SET current_version=next_version,state='revoked',audience='project'
    WHERE id=affected.id;

    INSERT INTO app.record_versions(
      organization_id,project_id,record_id,version,title,content,paths,state,created_by
    ) VALUES (
      affected.organization_id,affected.project_id,affected.id,next_version,
      'Expired context removed',redacted_content,'{}','revoked',affected.created_by
    );

    FOR destination IN
      SELECT p.id FROM app.projects p
      WHERE p.id=affected.project_id OR p.id IN (
        SELECT d.consumer_project_id FROM app.dependencies d
        WHERE d.organization_id=affected.organization_id
          AND d.provider_project_id=affected.project_id
      )
      ORDER BY p.id
    LOOP
      UPDATE app.projects SET revision=revision+1 WHERE id=destination
      RETURNING revision INTO next_revision;
      INSERT INTO app.changes(
        organization_id,project_id,revision,record_id,version,event_kind
      ) VALUES (
        affected.organization_id,destination,next_revision,affected.id,next_version,
        CASE WHEN destination=affected.project_id THEN 'revoked' ELSE 'invalidate' END
      );
    END LOOP;
    purged := purged+1;
  END LOOP;

  IF purged>0 THEN
    INSERT INTO app.operator_events(
      organization_id,project_id,target_id,operation,details
    )
    SELECT p.organization_id,p.id,p.id,'retention.purge',
      jsonb_build_object('records_scrubbed',purged)
    FROM app.projects p WHERE p.id=requested_project;
  END IF;
  RETURN purged;
END;
$$;
REVOKE ALL ON FUNCTION app.purge_expired_context(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_expired_context(uuid,integer) TO context_worker;
