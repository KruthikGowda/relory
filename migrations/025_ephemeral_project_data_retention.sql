CREATE INDEX receipts_project_created_at ON app.receipts(project_id,created_at);
CREATE INDEX feed_cursors_project_expiry_revision ON app.feed_cursors(project_id,expires_at,revision);
CREATE INDEX work_leases_project_cleanup ON app.work_leases(project_id,(COALESCE(finished_at,expires_at)));

CREATE FUNCTION app.purge_ephemeral_project_data(requested_project uuid,batch_size integer DEFAULT 100)
RETURNS TABLE (receipts_deleted integer,cursors_deleted integer,work_deleted integer,changes_deleted integer)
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
    SELECT project_id,subject_id,operation,idempotency_key
    FROM app.receipts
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
