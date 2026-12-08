CREATE OR REPLACE FUNCTION app.emit_change(target_record uuid, target_version integer, event_kind text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r app.records; dest uuid; rev bigint; own_rev bigint; consumer_event text;
BEGIN
  SELECT * INTO r FROM app.records WHERE id=target_record;
  IF NOT FOUND OR r.current_version<>target_version OR event_kind NOT IN ('proposed','updated','accepted','revoked')
    OR r.project_id<>app.active_project() OR r.organization_id<>app.active_org()
    OR NOT (app.live_session('context:publish') OR app.live_session('context:review')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  consumer_event := event_kind;
  IF r.kind IN ('api_contract','component_contract')
    AND ((event_kind='revoked' AND r.state='revoked')
      OR (event_kind='updated' AND r.state='proposed'))
    AND EXISTS (
      SELECT 1 FROM app.record_versions v
      WHERE v.record_id=r.id AND v.version=target_version-1 AND v.state='accepted'
    ) THEN
    consumer_event := 'invalidate';
  END IF;

  -- Sorted project locks prevent opposite dependency fanout deadlocks.
  FOR dest IN SELECT p.id FROM app.projects p WHERE p.id=r.project_id OR (
    r.kind IN ('api_contract','component_contract') AND p.id IN (
      SELECT d.consumer_project_id FROM app.dependencies d WHERE d.provider_project_id=r.project_id
    )
  ) ORDER BY p.id LOOP
    UPDATE app.projects SET revision=revision+1 WHERE id=dest RETURNING revision INTO rev;
    INSERT INTO app.changes(organization_id,project_id,revision,record_id,version,event_kind)
      VALUES(r.organization_id,dest,rev,r.id,target_version,
        CASE WHEN dest=r.project_id THEN event_kind ELSE consumer_event END);
    IF dest=r.project_id THEN own_rev:=rev; END IF;
  END LOOP;
  RETURN own_rev;
END;
$$;
