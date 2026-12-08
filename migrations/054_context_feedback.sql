CREATE TABLE app.context_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  session_id uuid NOT NULL,
  record_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  rating text NOT NULL CHECK (rating IN (
    'useful','not_relevant','stale','duplicate','conflicting','incomplete'
  )),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (project_id,session_id,record_id,version),
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id),
  FOREIGN KEY (subject_id) REFERENCES app.subjects(id),
  FOREIGN KEY (session_id) REFERENCES app.sessions(id),
  FOREIGN KEY (record_id,version) REFERENCES app.record_versions(record_id,version)
);
CREATE INDEX context_feedback_project_created_at
  ON app.context_feedback(project_id,created_at,id);
ALTER TABLE app.context_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.context_feedback FORCE ROW LEVEL SECURITY;
CREATE POLICY context_feedback_insert ON app.context_feedback FOR INSERT WITH CHECK (
  organization_id=app.active_org()
  AND project_id=app.active_project()
  AND subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
  AND session_id=nullif(current_setting('app.session_id',true),'')::uuid
  AND app.live_session('context:read')
  AND app.live_session('context:publish')
  AND EXISTS (
    SELECT 1 FROM app.records r
    JOIN app.record_versions v ON v.record_id=r.id AND v.version=context_feedback.version
      AND v.organization_id=r.organization_id AND v.project_id=r.project_id
    WHERE r.id=context_feedback.record_id
      AND r.organization_id=context_feedback.organization_id
      AND r.current_version=v.version
      AND r.state NOT IN ('revoked','superseded')
      AND r.expires_at>clock_timestamp()
      AND v.valid_from<=clock_timestamp()
      AND (v.valid_until IS NULL OR v.valid_until>clock_timestamp())
      AND app.can_read_project(
        r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted,r.id
      )
      AND app.source_record_visible(r.id)
  )
);
REVOKE ALL ON app.context_feedback FROM PUBLIC,context_app,context_worker;
CREATE FUNCTION app.record_context_feedback(
  requested_record uuid,requested_version integer,requested_rating text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE inserted_count integer;
BEGIN
  IF requested_rating NOT IN (
    'useful','not_relevant','stale','duplicate','conflicting','incomplete'
  ) OR NOT app.live_session('context:read') OR NOT app.live_session('context:publish')
    OR NOT EXISTS (
      SELECT 1 FROM app.records r
      JOIN app.record_versions v ON v.record_id=r.id AND v.version=requested_version
        AND v.organization_id=r.organization_id AND v.project_id=r.project_id
      WHERE r.id=requested_record AND r.organization_id=app.active_org()
        AND r.project_id=ANY(app.search_project_ids())
        AND r.current_version=v.version AND r.state NOT IN ('revoked','superseded')
        AND r.expires_at>clock_timestamp() AND v.valid_from<=clock_timestamp()
        AND (v.valid_until IS NULL OR v.valid_until>clock_timestamp())
        AND app.can_read_project(
          r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted,r.id
        )
        AND app.source_record_visible(r.id)
    ) THEN
    RAISE EXCEPTION 'feedback is not authorized' USING ERRCODE='42501';
  END IF;
  INSERT INTO app.context_feedback(
    organization_id,project_id,subject_id,session_id,record_id,version,rating
  ) VALUES (
    app.active_org(),app.active_project(),
    nullif(current_setting('app.subject_id',true),'')::uuid,
    nullif(current_setting('app.session_id',true),'')::uuid,
    requested_record,requested_version,requested_rating
  ) ON CONFLICT(project_id,session_id,record_id,version) DO NOTHING;
  GET DIAGNOSTICS inserted_count=ROW_COUNT;
  RETURN inserted_count=1;
END;
$$;
REVOKE ALL ON FUNCTION app.record_context_feedback(uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.record_context_feedback(uuid,integer,text) TO context_app;

DROP FUNCTION app.purge_ephemeral_project_data(uuid,integer);
CREATE OR REPLACE FUNCTION app.purge_ephemeral_project_data(
  requested_project uuid,batch_size integer DEFAULT 100
)
RETURNS TABLE (
  receipts_deleted integer,cursors_deleted integer,work_deleted integer,
  changes_deleted integer,feedback_deleted integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  current_revision bigint;
  change_floor bigint;
BEGIN
  IF requested_project IS NULL
    OR requested_project IS DISTINCT FROM app.worker_active_project()
    OR batch_size IS NULL OR batch_size<1 OR batch_size>500 THEN
    RAISE EXCEPTION 'invalid retention bounds' USING ERRCODE='22023';
  END IF;

  DELETE FROM app.receipts r USING (
    SELECT project_id,subject_id,operation,idempotency_key FROM app.receipts
    WHERE project_id=requested_project AND created_at<=clock_timestamp()-interval '90 days'
    ORDER BY created_at,subject_id,operation,idempotency_key
    LIMIT batch_size FOR UPDATE SKIP LOCKED
  ) expired
  WHERE r.project_id=expired.project_id AND r.subject_id=expired.subject_id
    AND r.operation=expired.operation AND r.idempotency_key=expired.idempotency_key;
  GET DIAGNOSTICS receipts_deleted=ROW_COUNT;

  DELETE FROM app.feed_cursors c USING (
    SELECT handle_hash FROM app.feed_cursors
    WHERE project_id=requested_project AND expires_at<=clock_timestamp()
    ORDER BY expires_at,handle_hash
    LIMIT batch_size FOR UPDATE SKIP LOCKED
  ) expired
  WHERE c.handle_hash=expired.handle_hash;
  GET DIAGNOSTICS cursors_deleted=ROW_COUNT;

  DELETE FROM app.work_leases w USING (
    SELECT id FROM app.work_leases
    WHERE project_id=requested_project
      AND COALESCE(finished_at,expires_at)<=clock_timestamp()-interval '7 days'
    ORDER BY COALESCE(finished_at,expires_at),id
    LIMIT batch_size FOR UPDATE SKIP LOCKED
  ) expired
  WHERE w.id=expired.id;
  GET DIAGNOSTICS work_deleted=ROW_COUNT;

  DELETE FROM app.context_feedback f USING (
    SELECT id FROM app.context_feedback
    WHERE project_id=requested_project AND created_at<=clock_timestamp()-interval '90 days'
    ORDER BY created_at,id
    LIMIT batch_size FOR UPDATE SKIP LOCKED
  ) expired
  WHERE f.id=expired.id;
  GET DIAGNOSTICS feedback_deleted=ROW_COUNT;

  SELECT p.revision INTO current_revision
  FROM app.projects p WHERE p.id=requested_project FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown worker project'; END IF;
  SELECT COALESCE(min(c.revision),current_revision) INTO change_floor
  FROM app.feed_cursors c
  WHERE c.project_id=requested_project AND c.expires_at>clock_timestamp();

  DELETE FROM app.changes c USING (
    SELECT project_id,revision FROM app.changes
    WHERE project_id=requested_project AND revision<=change_floor
    ORDER BY revision
    LIMIT batch_size
  ) safe_history
  WHERE c.project_id=safe_history.project_id AND c.revision=safe_history.revision;
  GET DIAGNOSTICS changes_deleted=ROW_COUNT;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION app.purge_ephemeral_project_data(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_ephemeral_project_data(uuid,integer) TO context_worker;

CREATE FUNCTION app.health_ready_054() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.health_ready_053()
    AND EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='054_context_feedback'
    )
    AND to_regclass('app.context_feedback') IS NOT NULL
    AND to_regprocedure('app.purge_ephemeral_project_data(uuid,integer)') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.health_ready_054() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_054() TO context_app;
