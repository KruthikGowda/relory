-- Reusable decisions and conventions can be cached by dependent projects.
-- Fan out content-free change events and invalidate cached shared versions
-- when an accepted reusable record is edited or revoked, just like contracts.
CREATE OR REPLACE FUNCTION app.emit_change(target_record uuid, target_version integer, event_kind text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r app.records; dest uuid; rev bigint; own_rev bigint; consumer_event text; event_restricted boolean;
BEGIN
  SELECT * INTO r FROM app.records WHERE id=target_record;
  IF NOT FOUND OR r.current_version<>target_version OR event_kind NOT IN ('proposed','updated','accepted','revoked')
    OR r.project_id<>app.active_project() OR r.organization_id<>app.active_org()
    OR NOT (app.live_session('context:publish') OR app.live_session('context:review')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  consumer_event := event_kind;
  IF ((r.kind IN ('api_contract','component_contract'))
      OR (r.kind IN ('decision','convention') AND r.reusable_requested))
    AND ((event_kind='revoked' AND r.state='revoked')
      OR (event_kind='updated' AND r.state='proposed'))
    AND EXISTS (
      SELECT 1 FROM app.record_versions v
      WHERE v.record_id=r.id AND v.version=target_version-1 AND v.state='accepted'
    ) THEN
    consumer_event := 'invalidate';
  END IF;

  FOR dest IN SELECT p.id FROM app.projects p WHERE p.id=r.project_id OR (
    ((r.kind IN ('api_contract','component_contract'))
      OR (r.kind IN ('decision','convention') AND r.reusable_requested))
    AND p.id IN (
      SELECT d.consumer_project_id FROM app.dependencies d WHERE d.provider_project_id=r.project_id
    )
  ) ORDER BY p.id LOOP
    UPDATE app.projects SET revision=revision+1 WHERE id=dest RETURNING revision INTO rev;
    event_restricted := r.restricted AND NOT (dest<>r.project_id AND consumer_event='invalidate');
    INSERT INTO app.changes(organization_id,project_id,revision,record_id,version,event_kind,restricted)
      VALUES(r.organization_id,dest,rev,r.id,target_version,
        CASE WHEN dest=r.project_id THEN event_kind ELSE consumer_event END,event_restricted);
    IF dest=r.project_id THEN own_rev:=rev; END IF;
  END LOOP;
  RETURN own_rev;
END;
$$;

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.schema_migrations WHERE name='032_reusable_context_invalidation')
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.rate_limit_buckets') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='feed_cursors' AND column_name='last_record_id'
    )
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
