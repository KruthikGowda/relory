ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','session.create','session.revoke',
  'source.register','source.disable','source.credential.set','source.credential.clear',
  'worker.bind','worker.unbind','retention.purge','deletion.replay'
));

CREATE TABLE app.deletion_ledger (
  record_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('source_disabled','expired')),
  source_id uuid,
  deleted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id)
);
CREATE INDEX deletion_ledger_project ON app.deletion_ledger(project_id,record_id);
REVOKE ALL ON app.deletion_ledger FROM PUBLIC,context_app,context_worker;

CREATE FUNCTION app.capture_source_deletion_ledger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO app.deletion_ledger(record_id,organization_id,project_id,reason,source_id)
  SELECT l.record_id,l.organization_id,l.project_id,'source_disabled',NEW.id
  FROM app.source_record_lineage l WHERE l.source_id=NEW.id
  ON CONFLICT(record_id) DO UPDATE SET
    reason='source_disabled',source_id=EXCLUDED.source_id,updated_at=clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.capture_source_deletion_ledger() FROM PUBLIC;

CREATE TRIGGER source_disable_00_deletion_ledger
AFTER UPDATE OF state ON app.source_registry
FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state='disabled')
EXECUTE FUNCTION app.capture_source_deletion_ledger();

CREATE FUNCTION app.capture_expired_deletion_ledger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO app.deletion_ledger(record_id,organization_id,project_id,reason)
  VALUES(NEW.id,NEW.organization_id,NEW.project_id,'expired')
  ON CONFLICT(record_id) DO UPDATE SET
    reason=CASE WHEN app.deletion_ledger.reason='source_disabled'
      THEN app.deletion_ledger.reason ELSE EXCLUDED.reason END,
    updated_at=clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.capture_expired_deletion_ledger() FROM PUBLIC;

CREATE TRIGGER record_expiry_00_deletion_ledger
AFTER UPDATE OF state ON app.records
FOR EACH ROW WHEN (
  OLD.state IS DISTINCT FROM NEW.state AND NEW.state='revoked'
  AND NEW.expires_at<=clock_timestamp()
)
EXECUTE FUNCTION app.capture_expired_deletion_ledger();

CREATE FUNCTION app.replay_deletion_ledger(requested_project uuid,batch_size integer DEFAULT 100)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  affected record;
  destination uuid;
  next_revision bigint;
  next_version integer;
  replayed integer := 0;
  replay_content constant text := 'This context was removed from the deletion ledger during recovery.';
BEGIN
  IF requested_project IS NULL
    OR requested_project IS DISTINCT FROM app.worker_active_project()
    OR batch_size IS NULL OR batch_size<1 OR batch_size>500 THEN
    RAISE EXCEPTION 'invalid deletion replay bounds' USING ERRCODE='22023';
  END IF;

  PERFORM p.id FROM app.projects p
  WHERE p.id=requested_project OR p.id IN (
    SELECT d.consumer_project_id FROM app.dependencies d
    WHERE d.provider_project_id=requested_project
  )
  ORDER BY p.id FOR UPDATE;

  FOR affected IN
    SELECT r.id,r.organization_id,r.project_id,r.current_version,r.created_by
    FROM app.deletion_ledger l
    JOIN app.records r ON r.id=l.record_id
      AND r.organization_id=l.organization_id AND r.project_id=l.project_id
    WHERE l.project_id=requested_project
      AND (
        r.state<>'revoked' OR r.audience<>'project' OR EXISTS (
          SELECT 1 FROM app.record_versions v
          WHERE v.organization_id=r.organization_id AND v.project_id=r.project_id
            AND v.record_id=r.id AND (
              v.state<>'revoked' OR v.paths<>'{}'::text[]
              OR v.title NOT IN ('Revoked source-derived context','Expired context removed','Restored context removed')
              OR v.content NOT IN (
                'Source access was disabled; derived content was removed.',
                'Context content was removed by the retention policy.',
                replay_content
              )
            )
        )
      )
    ORDER BY r.id LIMIT batch_size FOR UPDATE OF r SKIP LOCKED
  LOOP
    next_version := affected.current_version+1;
    UPDATE app.record_versions SET
      title='Restored context removed',content=replay_content,paths='{}',state='revoked'
    WHERE organization_id=affected.organization_id AND project_id=affected.project_id
      AND record_id=affected.id;
    UPDATE app.records SET current_version=next_version,state='revoked',audience='project'
    WHERE id=affected.id;
    INSERT INTO app.record_versions(
      organization_id,project_id,record_id,version,title,content,paths,state,created_by
    ) VALUES (
      affected.organization_id,affected.project_id,affected.id,next_version,
      'Restored context removed',replay_content,'{}','revoked',affected.created_by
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
    replayed := replayed+1;
  END LOOP;

  IF replayed>0 THEN
    INSERT INTO app.operator_events(
      organization_id,project_id,target_id,operation,details
    )
    SELECT p.organization_id,p.id,p.id,'deletion.replay',
      jsonb_build_object('records_scrubbed',replayed)
    FROM app.projects p WHERE p.id=requested_project;
  END IF;
  RETURN replayed;
END;
$$;
REVOKE ALL ON FUNCTION app.replay_deletion_ledger(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.replay_deletion_ledger(uuid,integer) TO context_worker;
