ALTER TABLE app.projects
  ADD COLUMN share_agent_contracts boolean NOT NULL DEFAULT false;

CREATE FUNCTION app.project_agent_contract_sharing_enabled() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT COALESCE((
    SELECT p.share_agent_contracts FROM app.projects p
    WHERE p.id=app.active_project() AND p.organization_id=app.active_org()
      AND app.live_session('context:publish')
  ),false);
$$;
REVOKE ALL ON FUNCTION app.project_agent_contract_sharing_enabled() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.project_agent_contract_sharing_enabled() TO context_app;

CREATE FUNCTION app.can_auto_accept_agent_contract(requested_record uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.live_session('context:publish')
    AND app.project_agent_contract_sharing_enabled()
    AND EXISTS (
      SELECT 1 FROM app.records r
      WHERE r.id=requested_record AND r.organization_id=app.active_org()
        AND r.project_id=app.active_project()
        AND r.created_by=nullif(current_setting('app.subject_id',true),'')::uuid
        AND r.state IN ('proposed','accepted') AND r.audience IN ('project','consumers')
        AND r.reusable_requested AND NOT r.restricted
        AND r.kind IN ('api_contract','component_contract')
        AND r.expires_at>clock_timestamp()
    )
    AND NOT EXISTS (
      SELECT 1 FROM app.source_record_lineage l
      WHERE l.record_id=requested_record AND l.organization_id=app.active_org()
        AND l.project_id=app.active_project()
    );
$$;
REVOKE ALL ON FUNCTION app.can_auto_accept_agent_contract(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_auto_accept_agent_contract(uuid) TO context_app;

CREATE OR REPLACE FUNCTION app.can_agent_supersede_record(target_record uuid) RETURNS boolean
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
      AND replacement.kind=target.kind AND NOT replacement.restricted
      AND replacement.reusable_requested
      AND replacement.created_by=nullif(current_setting('app.subject_id',true),'')::uuid
      AND NOT EXISTS (
        SELECT 1 FROM app.source_record_lineage lineage WHERE lineage.record_id=replacement.id
      )
      AND (
        (replacement.kind IN ('decision','convention') AND provider.share_reusable_context)
        OR (replacement.kind IN ('api_contract','component_contract')
          AND provider.share_agent_contracts)
      )
  );
$$;
REVOKE ALL ON FUNCTION app.can_agent_supersede_record(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_agent_supersede_record(uuid) TO context_app;

CREATE OR REPLACE FUNCTION app.can_auto_accept_reusable_record(requested_record uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.live_session('context:publish') AND app.project_reusable_sharing_enabled()
    AND EXISTS (
      SELECT 1 FROM app.records r
      WHERE r.id=requested_record AND r.organization_id=app.active_org()
        AND r.project_id=app.active_project()
        AND r.created_by=nullif(current_setting('app.subject_id',true),'')::uuid
        AND r.state IN ('proposed','accepted') AND r.audience IN ('project','consumers')
        AND r.reusable_requested AND NOT r.restricted
        AND r.kind IN ('decision','convention') AND r.expires_at>clock_timestamp()
    )
    AND NOT EXISTS (
      SELECT 1 FROM app.source_record_lineage l
      WHERE l.record_id=requested_record AND l.organization_id=app.active_org()
        AND l.project_id=app.active_project()
    );
$$;
REVOKE ALL ON FUNCTION app.can_auto_accept_reusable_record(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_auto_accept_reusable_record(uuid) TO context_app;

DROP FUNCTION app.search_record_ids(text);
DROP POLICY record_read ON app.records;
DROP FUNCTION app.context_provenance(uuid);
DROP FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean);

CREATE OR REPLACE FUNCTION app.can_read_project(
  owner_project uuid,
  record_audience text,
  record_state text,
  record_kind text,
  reusable_requested boolean,
  is_restricted boolean,
  requested_record uuid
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
              (record_kind IN ('api_contract','component_contract') AND (
                p.share_contracts OR (
                  p.share_agent_contracts AND reusable_requested
                  AND NOT EXISTS (
                    SELECT 1 FROM app.source_record_lineage l
                    WHERE l.organization_id=app.active_org() AND l.project_id=owner_project
                      AND l.record_id=requested_record
                  )
                )
              ))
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
REVOKE ALL ON FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean,uuid) TO context_app;

CREATE FUNCTION app.context_provenance(requested_record uuid)
RETURNS TABLE (
  provider_project_id uuid,
  source_backed boolean,
  source_ref text,
  source_path text,
  source_commit_sha text,
  source_content_sha256 text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT r.project_id,(l.record_id IS NOT NULL),s.source_ref,l.source_path,
    l.source_commit_sha,l.source_content_sha256
  FROM app.records r
  LEFT JOIN app.source_record_lineage l
    ON l.organization_id=r.organization_id AND l.project_id=r.project_id AND l.record_id=r.id
  LEFT JOIN app.source_registry s
    ON s.organization_id=l.organization_id AND s.project_id=l.project_id AND s.id=l.source_id
  WHERE r.id=requested_record AND r.organization_id=app.active_org()
    AND r.expires_at>clock_timestamp() AND r.state NOT IN ('revoked','superseded')
    AND app.live_session('context:read')
    AND app.can_read_project(
      r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted,r.id
    )
    AND app.source_record_visible(r.id);
$$;
REVOKE ALL ON FUNCTION app.context_provenance(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.context_provenance(uuid) TO context_app;

CREATE FUNCTION app.search_record_ids(search_query text)
RETURNS TABLE(record_id uuid,version integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT v.record_id,v.version
  FROM app.record_versions v
  JOIN app.records r ON r.id=v.record_id
    AND r.organization_id=v.organization_id AND r.project_id=v.project_id
    AND r.current_version=v.version
  WHERE v.organization_id=app.active_org()
    AND v.project_id=ANY(app.search_project_ids())
    AND r.state NOT IN ('revoked','superseded')
    AND r.expires_at>clock_timestamp()
    AND app.live_session('context:read')
    AND app.can_read_project(
      r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted,r.id
    )
    AND app.source_record_visible(r.id)
    AND (
      v.search_vector_code @@ plainto_tsquery('simple',lower(search_query))
      OR v.search_vector @@ plainto_tsquery('english',search_query)
      OR to_tsvector('simple',lower(coalesce(v.declared_repository_ref,'') || ' ' ||
        coalesce(v.declared_branch,'') || ' ' || coalesce(v.declared_commit_sha,'') || ' ' ||
        coalesce(v.declared_migration_id,'')))
        @@ plainto_tsquery('simple',lower(search_query))
    );
$$;
REVOKE ALL ON FUNCTION app.search_record_ids(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_record_ids(text) TO context_app;

CREATE POLICY record_read ON app.records FOR SELECT USING (
  organization_id=app.active_org() AND expires_at>clock_timestamp()
  AND app.can_read_project(
    project_id,audience,state,kind,reusable_requested,restricted,id
  )
  AND app.source_record_visible(id)
);

CREATE OR REPLACE FUNCTION app.search_project_ids() RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT COALESCE(array_agg(candidate.project_id ORDER BY candidate.project_id),ARRAY[]::uuid[])
  FROM (
    SELECT app.active_project() AS project_id
    WHERE app.live_session('context:read')
    UNION
    SELECT d.provider_project_id
    FROM app.dependencies d
    JOIN app.projects p ON p.id=d.provider_project_id
    WHERE d.organization_id=app.active_org()
      AND d.consumer_project_id=app.active_project()
      AND (p.share_contracts OR p.share_reusable_context OR p.share_agent_contracts)
      AND app.live_session('context:read')
  ) candidate;
$$;
REVOKE ALL ON FUNCTION app.search_project_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_project_ids() TO context_app;

CREATE OR REPLACE FUNCTION app.feed_epoch() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT md5(COALESCE(string_agg(
    p.id::text || ':' || p.auth_epoch::text || ':' || p.share_contracts::text || ':'
      || p.share_reusable_context::text || ':' || p.share_agent_contracts::text || ':' || COALESCE((
        SELECT string_agg(s.id::text || ':' || s.state || ':' || s.all_project_members_authorized::text
          || ':' || s.gitlab_acl_authorized::text || ':' || CASE
            WHEN s.gitlab_acl_checked_at IS NULL
              OR s.gitlab_acl_checked_at<=clock_timestamp()-interval '15 minutes'
            THEN 'stale' ELSE 'fresh' END,
          ',' ORDER BY s.id) FROM app.source_registry s
        WHERE s.organization_id=p.organization_id AND s.project_id=p.id
          AND s.source_type='gitlab_project'
      ),''), ',' ORDER BY p.id),''))
  FROM app.projects p WHERE p.id=app.active_project() OR p.id IN (
    SELECT d.provider_project_id FROM app.dependencies d
    WHERE d.organization_id=app.active_org() AND d.consumer_project_id=app.active_project()
  );
$$;
REVOKE ALL ON FUNCTION app.feed_epoch() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.feed_epoch() TO context_app;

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
        OR (kind IN ('api_contract','component_contract')
          AND app.can_auto_accept_agent_contract(id))
      )
    )
    OR (
      state='superseded' AND audience='project'
      AND (app.live_session('context:review') OR app.can_agent_supersede_record(id))
    )
  )
);

CREATE POLICY version_agent_contract_auto_accept_update ON app.record_versions FOR UPDATE USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND app.can_auto_accept_agent_contract(record_id)
  AND version=(SELECT r.current_version FROM app.records r WHERE r.id=record_id)
) WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND state='accepted' AND app.can_auto_accept_agent_contract(record_id)
);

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
  fanout_allowed boolean;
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

  IF r.state='proposed' AND event_kind IN ('proposed','updated') AND consumer_event<>'invalidate' THEN
    RETURN own_rev;
  END IF;

  fanout_allowed:=false;
  IF consumer_event<>'invalidate' AND event_kind IN ('proposed','updated','accepted')
    AND r.kind IN ('api_contract','component_contract')
    AND r.state='accepted' AND r.audience='consumers' AND NOT r.restricted THEN
    IF EXISTS (SELECT 1 FROM app.source_record_lineage l WHERE l.record_id=r.id) THEN
      SELECT p.share_contracts INTO fanout_allowed FROM app.projects p
      WHERE p.id=r.project_id AND p.organization_id=r.organization_id;
    ELSIF r.reusable_requested THEN
      SELECT p.share_agent_contracts INTO fanout_allowed FROM app.projects p
      WHERE p.id=r.project_id AND p.organization_id=r.organization_id;
    END IF;
  END IF;

  IF fanout_allowed THEN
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

ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','project.reusable.set',
  'project.agent_contracts.set','session.create','session.revoke','source.register',
  'source.visibility.confirm','source.visibility.invalidate','source.disable',
  'source.credential.set','source.credential.clear','source.gitlab_user.link',
  'source.gitlab_user.unlink','worker.bind','worker.unbind','retention.purge',
  'deletion.replay','deletion.import'
));
