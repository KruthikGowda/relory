ALTER TABLE app.records
  ADD COLUMN supersedes_record_id uuid,
  ADD COLUMN supersedes_version integer,
  ADD CONSTRAINT records_supersedes_same_project
    FOREIGN KEY (organization_id,project_id,supersedes_record_id)
    REFERENCES app.records(organization_id,project_id,id),
  ADD CONSTRAINT records_cannot_supersede_self
    CHECK (supersedes_record_id IS NULL OR supersedes_record_id<>id),
  ADD CONSTRAINT records_supersedes_version_pair
    CHECK ((supersedes_record_id IS NULL)=(supersedes_version IS NULL)
      AND (supersedes_version IS NULL OR supersedes_version>0));

CREATE INDEX records_superseded_target ON app.records(project_id,supersedes_record_id)
  WHERE supersedes_record_id IS NOT NULL;

CREATE FUNCTION app.can_agent_supersede_record(target_record uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.live_session('context:publish') AND EXISTS (
    SELECT 1
    FROM app.records target
    JOIN app.records replacement
      ON replacement.organization_id=target.organization_id
      AND replacement.project_id=target.project_id
      AND replacement.supersedes_record_id=target.id
    JOIN app.projects provider
      ON provider.organization_id=target.organization_id AND provider.id=target.project_id
    WHERE target.id=target_record
      AND target.organization_id=app.active_org()
      AND target.project_id=app.active_project()
      AND target.state='accepted' AND NOT target.restricted
      AND target.current_version=replacement.supersedes_version
      AND NOT EXISTS (
        SELECT 1 FROM app.source_record_lineage lineage WHERE lineage.record_id=target.id
      )
      AND replacement.state='accepted' AND replacement.audience='consumers'
      AND replacement.kind=target.kind AND replacement.kind IN ('decision','convention')
      AND replacement.reusable_requested AND NOT replacement.restricted
      AND replacement.created_by=nullif(current_setting('app.subject_id',true),'')::uuid
      AND provider.share_reusable_context
  );
$$;
REVOKE ALL ON FUNCTION app.can_agent_supersede_record(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_agent_supersede_record(uuid) TO context_app;

DROP POLICY record_update ON app.records;
CREATE POLICY record_update ON app.records FOR UPDATE USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND (app.live_session('context:publish') OR app.live_session('context:review'))
) WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND (
    (state='proposed' AND audience='project' AND app.live_session('context:publish'))
    OR (app.live_session('context:review') AND audience='project')
    OR (
      state='accepted' AND audience='consumers' AND (
        (kind IN ('api_contract','component_contract')
          AND app.project_contract_sharing_enabled_for_review())
        OR (kind IN ('decision','convention') AND reusable_requested
          AND app.project_reusable_sharing_enabled_for_review())
        OR (kind IN ('api_contract','component_contract')
          AND app.can_auto_accept_source_record(id))
        OR (kind IN ('decision','convention') AND app.can_auto_accept_reusable_record(id))
      )
    )
    OR (
      state='superseded' AND audience='project'
      AND (app.live_session('context:review') OR app.can_agent_supersede_record(id))
    )
  )
);

CREATE OR REPLACE FUNCTION app.emit_change(target_record uuid, target_version integer, event_kind text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r app.records; dest uuid; rev bigint; own_rev bigint; consumer_event text; event_restricted boolean;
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

  consumer_event := event_kind;
  IF ((r.kind IN ('api_contract','component_contract'))
      OR (r.kind IN ('decision','convention') AND r.reusable_requested))
    AND ((event_kind IN ('revoked','superseded') AND r.state=event_kind)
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
    EXISTS (SELECT 1 FROM public.schema_migrations WHERE name='038_context_supersession')
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.rate_limit_buckets') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='records' AND column_name='supersedes_record_id'
    )
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
