ALTER TABLE app.records
  ADD COLUMN restricted boolean NOT NULL DEFAULT false;
ALTER TABLE app.changes
  ADD COLUMN restricted boolean NOT NULL DEFAULT false;

-- A content-free invalidation for a previously shared record remains visible
-- when an edit makes that record restricted, so consumer caches can clear it.
DROP POLICY changes_read ON app.changes;
CREATE POLICY changes_read ON app.changes FOR SELECT USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND app.live_session('context:read') AND NOT restricted
);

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
  IF r.kind IN ('api_contract','component_contract')
    AND ((event_kind='revoked' AND r.state='revoked')
      OR (event_kind='updated' AND r.state='proposed'))
    AND EXISTS (
      SELECT 1 FROM app.record_versions v
      WHERE v.record_id=r.id AND v.version=target_version-1 AND v.state='accepted'
    ) THEN
    consumer_event := 'invalidate';
  END IF;
  FOR dest IN SELECT p.id FROM app.projects p WHERE p.id=r.project_id OR (
    r.kind IN ('api_contract','component_contract') AND p.id IN (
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
      )
    );
$$;
REVOKE ALL ON FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean) TO context_app;

DROP POLICY record_read ON app.records;
CREATE POLICY record_read ON app.records FOR SELECT USING (
  organization_id=app.active_org() AND expires_at>clock_timestamp()
  AND app.can_read_project(project_id,audience,state,kind,reusable_requested,restricted)
  AND app.source_record_visible(id)
);

CREATE OR REPLACE FUNCTION app.context_provenance(requested_record uuid)
RETURNS TABLE (
  provider_project_id uuid,
  source_backed boolean,
  source_ref text,
  source_path text,
  source_commit_sha text,
  source_content_sha256 text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog
AS $$
  SELECT r.project_id,
    (l.record_id IS NOT NULL),
    s.source_ref,
    l.source_path,
    l.source_commit_sha,
    l.source_content_sha256
  FROM app.records r
  LEFT JOIN app.source_record_lineage l
    ON l.organization_id=r.organization_id AND l.project_id=r.project_id AND l.record_id=r.id
  LEFT JOIN app.source_registry s
    ON s.organization_id=l.organization_id AND s.project_id=l.project_id AND s.id=l.source_id
  WHERE r.id=requested_record AND r.organization_id=app.active_org()
    AND r.expires_at>clock_timestamp() AND r.state NOT IN ('revoked','superseded')
    AND app.live_session('context:read')
    AND app.can_read_project(r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted)
    AND app.source_record_visible(r.id)
$$;
REVOKE ALL ON FUNCTION app.context_provenance(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.context_provenance(uuid) TO context_app;

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.schema_migrations WHERE name='029_restricted_context')
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.rate_limit_buckets') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='records' AND column_name='restricted'
    )
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
