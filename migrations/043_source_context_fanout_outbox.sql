CREATE TABLE app.context_change_fanout_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  record_id uuid NOT NULL,
  version integer NOT NULL,
  event_kind text NOT NULL CHECK (event_kind IN ('proposed','updated','accepted')),
  restricted boolean NOT NULL DEFAULT false,
  last_consumer_project_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id,project_id,record_id)
    REFERENCES app.records(organization_id,project_id,id) ON DELETE CASCADE,
  FOREIGN KEY (record_id,version) REFERENCES app.record_versions(record_id,version) ON DELETE CASCADE,
  CONSTRAINT context_change_fanout_unique_record_event
    UNIQUE (project_id,record_id,version,event_kind)
);
CREATE INDEX context_change_fanout_pending
  ON app.context_change_fanout_outbox(project_id,id);
REVOKE ALL ON app.context_change_fanout_outbox FROM PUBLIC,context_app,context_worker;

CREATE FUNCTION app.worker_dispatch_context_fanout(
  requested_project uuid,
  event_limit integer,
  consumer_limit integer
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item record; dest uuid; current_consumer uuid; current_revision bigint; dispatched integer:=0;
BEGIN
  IF requested_project IS NULL OR requested_project IS DISTINCT FROM app.worker_active_project()
    OR event_limit IS NULL OR event_limit<1 OR event_limit>20
    OR consumer_limit IS NULL OR consumer_limit<1 OR consumer_limit>100 THEN
    RAISE EXCEPTION 'invalid fanout batch';
  END IF;

  FOR item IN
    SELECT * FROM app.context_change_fanout_outbox o
    WHERE o.project_id=requested_project
    ORDER BY o.id
    LIMIT event_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    current_consumer:=item.last_consumer_project_id;
    FOR dest IN
      SELECT d.consumer_project_id
      FROM app.dependencies d
      WHERE d.organization_id=item.organization_id
        AND d.provider_project_id=requested_project
        AND (current_consumer IS NULL OR d.consumer_project_id>current_consumer)
      ORDER BY d.consumer_project_id
      LIMIT consumer_limit
    LOOP
      UPDATE app.projects SET revision=revision+1
      WHERE organization_id=item.organization_id AND id=dest
      RETURNING revision INTO current_revision;
      IF FOUND THEN
        INSERT INTO app.changes(
          organization_id,project_id,revision,record_id,version,event_kind,restricted
        ) VALUES(
          item.organization_id,dest,current_revision,item.record_id,item.version,
          item.event_kind,item.restricted
        );
        dispatched:=dispatched+1;
      END IF;
      current_consumer:=dest;
    END LOOP;

    IF NOT EXISTS (
      SELECT 1 FROM app.dependencies d
      WHERE d.organization_id=item.organization_id
        AND d.provider_project_id=requested_project
        AND (current_consumer IS NULL OR d.consumer_project_id>current_consumer)
    ) THEN
      DELETE FROM app.context_change_fanout_outbox WHERE id=item.id;
    ELSE
      UPDATE app.context_change_fanout_outbox
      SET last_consumer_project_id=current_consumer
      WHERE id=item.id;
    END IF;
  END LOOP;
  RETURN dispatched;
END;
$$;
REVOKE ALL ON FUNCTION app.worker_dispatch_context_fanout(uuid,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_dispatch_context_fanout(uuid,integer,integer) TO context_worker;

CREATE FUNCTION app.worker_context_fanout_backlog(requested_project uuid)
RETURNS TABLE(pending_events integer, backlog_capped boolean, oldest_pending_seconds integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE observed integer;
BEGIN
  IF requested_project IS NULL OR requested_project IS DISTINCT FROM app.worker_active_project() THEN
    RAISE EXCEPTION 'invalid fanout project';
  END IF;

  WITH bounded AS (
    SELECT created_at FROM app.context_change_fanout_outbox
    WHERE project_id=requested_project ORDER BY id LIMIT 1001
  )
  SELECT count(*)::integer,
    count(*)>1000,
    COALESCE(ceil(EXTRACT(epoch FROM clock_timestamp()-min(created_at)))::integer,0)
  INTO observed, backlog_capped, oldest_pending_seconds
  FROM bounded;
  pending_events:=LEAST(observed,1000);
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION app.worker_context_fanout_backlog(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_context_fanout_backlog(uuid) TO context_worker;

CREATE FUNCTION app.project_shared_context_delivery() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE
    WHEN NOT app.live_session('context:read') THEN 'unavailable'
    WHEN EXISTS (
      SELECT 1 FROM app.context_change_fanout_outbox o
      JOIN app.dependencies d ON d.organization_id=o.organization_id
        AND d.provider_project_id=o.project_id
      WHERE o.organization_id=app.active_org()
        AND d.consumer_project_id=app.active_project()
        AND (o.last_consumer_project_id IS NULL
          OR app.active_project()>o.last_consumer_project_id)
    ) THEN 'updating'
    ELSE 'current'
  END;
$$;
REVOKE ALL ON FUNCTION app.project_shared_context_delivery() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.project_shared_context_delivery() TO context_app;

CREATE OR REPLACE FUNCTION app.can_read_project(
  owner_project uuid,
  record_audience text,
  record_state text,
  record_kind text,
  reusable_requested boolean,
  is_restricted boolean
) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.live_session('context:read')
    AND NOT is_restricted
    AND (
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
        AND NOT EXISTS (
          SELECT 1 FROM app.context_change_fanout_outbox o
          WHERE o.organization_id=app.active_org() AND o.project_id=owner_project
            AND (o.last_consumer_project_id IS NULL
              OR app.active_project()>o.last_consumer_project_id)
        )
      )
    );
$$;
REVOKE ALL ON FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean) TO context_app;

CREATE OR REPLACE FUNCTION app.emit_change(
  target_record uuid,
  target_version integer,
  event_kind text
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  r app.records;
  dest uuid;
  rev bigint;
  own_rev bigint;
  consumer_event text;
  event_restricted boolean;
  consumer_count integer;
BEGIN
  SELECT * INTO r FROM app.records WHERE id=target_record;
  IF NOT FOUND OR r.current_version<>target_version
    OR event_kind NOT IN ('proposed','updated','accepted','revoked','superseded')
    OR (event_kind='superseded' AND (r.state<>'superseded' OR NOT EXISTS (
      SELECT 1 FROM app.record_versions prior
      WHERE prior.record_id=r.id AND prior.version=target_version-1 AND prior.state='accepted'
    )))
    OR r.project_id<>app.active_project() OR r.organization_id<>app.active_org()
    OR NOT (app.live_session('context:publish') OR app.live_session('context:review')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  consumer_event:=event_kind;
  IF ((r.kind IN ('api_contract','component_contract'))
      OR (r.kind IN ('decision','convention') AND r.reusable_requested))
    AND ((event_kind IN ('revoked','superseded') AND r.state=event_kind)
      OR (event_kind='updated' AND r.state='proposed'))
    AND EXISTS (
      SELECT 1 FROM app.record_versions v
      WHERE v.record_id=r.id AND v.version=target_version-1 AND v.state='accepted'
    ) THEN
    consumer_event:='invalidate';
  END IF;

  UPDATE app.projects SET revision=revision+1
  WHERE id=r.project_id AND organization_id=r.organization_id
  RETURNING revision INTO own_rev;
  INSERT INTO app.changes(organization_id,project_id,revision,record_id,version,event_kind,restricted)
    VALUES(r.organization_id,r.project_id,own_rev,r.id,target_version,event_kind,r.restricted);

  -- Drafts are not visible to consumers, so do not fan their events out. A draft
  -- replacing an accepted record still sends the synchronous invalidation below.
  IF r.state='proposed' AND event_kind IN ('proposed','updated') AND consumer_event<>'invalidate' THEN
    RETURN own_rev;
  END IF;

  IF consumer_event<>'invalidate' AND event_kind IN ('proposed','updated','accepted')
    AND r.kind IN ('api_contract','component_contract')
    AND r.state='accepted' AND r.audience='consumers' AND NOT r.restricted
    AND EXISTS (SELECT 1 FROM app.source_record_lineage l WHERE l.record_id=r.id)
    AND EXISTS (
      SELECT 1 FROM app.projects p WHERE p.id=r.project_id
        AND p.organization_id=r.organization_id AND p.share_contracts
    ) THEN
    -- Only the threshold matters. Stop after 100 indexed dependency rows instead
    -- of counting every consumer on a high-fanout provider.
    SELECT count(*)::integer INTO consumer_count FROM (
      SELECT 1 FROM app.dependencies d
      WHERE d.organization_id=r.organization_id AND d.provider_project_id=r.project_id
      LIMIT 100
    ) dependents;
    IF consumer_count>=100 THEN
      INSERT INTO app.context_change_fanout_outbox(
        organization_id,project_id,record_id,version,event_kind,restricted
      ) VALUES(r.organization_id,r.project_id,r.id,target_version,consumer_event,false)
      ON CONFLICT ON CONSTRAINT context_change_fanout_unique_record_event DO NOTHING;
      RETURN own_rev;
    END IF;
  END IF;

  FOR dest IN
    SELECT p.id FROM app.projects p
    WHERE p.id<>r.project_id AND p.organization_id=r.organization_id
      AND ((r.kind IN ('api_contract','component_contract'))
        OR (r.kind IN ('decision','convention') AND r.reusable_requested))
      AND p.id IN (
        SELECT d.consumer_project_id FROM app.dependencies d
        WHERE d.organization_id=r.organization_id AND d.provider_project_id=r.project_id
      )
    ORDER BY p.id
  LOOP
    UPDATE app.projects SET revision=revision+1 WHERE id=dest RETURNING revision INTO rev;
    event_restricted:=r.restricted AND consumer_event<>'invalidate';
    INSERT INTO app.changes(organization_id,project_id,revision,record_id,version,event_kind,restricted)
      VALUES(r.organization_id,dest,rev,r.id,target_version,consumer_event,event_restricted);
  END LOOP;
  RETURN own_rev;
END;
$$;

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='043_source_context_fanout_outbox'
    )
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.context_change_fanout_outbox') IS NOT NULL
    AND to_regprocedure('app.worker_dispatch_context_fanout(uuid,integer,integer)') IS NOT NULL
    AND to_regprocedure('app.worker_context_fanout_backlog(uuid)') IS NOT NULL
    AND to_regprocedure('app.project_shared_context_delivery()') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND to_regprocedure('app.project_source_context_access()') IS NOT NULL
    AND to_regprocedure('app.project_source_reconciliation_status()') IS NOT NULL
    AND to_regprocedure('app.worker_record_gitlab_snapshot(uuid,text,boolean)') IS NOT NULL
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
