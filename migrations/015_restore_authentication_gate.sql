ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','session.create','session.revoke',
  'source.register','source.disable','source.credential.set','source.credential.clear',
  'worker.bind','worker.unbind','retention.purge','deletion.replay','deletion.import'
));

CREATE TABLE app.project_recovery_gates (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('pending','ready')),
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  PRIMARY KEY (project_id),
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id),
  CHECK ((state='ready') = (completed_at IS NOT NULL))
);
REVOKE ALL ON app.project_recovery_gates FROM PUBLIC,context_app,context_worker;

CREATE FUNCTION app.project_recovery_ready(requested_project uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT requested_project IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM app.project_recovery_gates g
    WHERE g.state='pending' AND (
      g.project_id=requested_project OR g.project_id IN (
        SELECT d.provider_project_id FROM app.dependencies d
        WHERE d.consumer_project_id=requested_project
      )
    )
  );
$$;
REVOKE ALL ON FUNCTION app.project_recovery_ready(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.project_recovery_ready(uuid) TO context_app,context_worker;

CREATE OR REPLACE FUNCTION app.authenticate_token(digest text) RETURNS TABLE (
  organization_id uuid, project_id uuid, subject_id uuid, session_id uuid, scopes text[]
) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.organization_id,s.project_id,s.subject_id,s.id,s.scopes
  FROM app.sessions s JOIN app.subjects u ON u.id=s.subject_id
  JOIN app.memberships m ON m.project_id=s.project_id AND m.subject_id=s.subject_id
  WHERE s.token_hash=digest AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    AND NOT u.disabled AND app.project_recovery_ready(s.project_id)
    AND (s.oidc_identity_hash IS NULL OR EXISTS (
      SELECT 1 FROM app.external_identities e
      WHERE e.organization_id=s.organization_id AND e.subject_id=s.subject_id
        AND e.issuer=s.oidc_issuer AND e.identity_hash=s.oidc_identity_hash
    ));
$$;

CREATE OR REPLACE FUNCTION app.live_session(required_scope text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.sessions s JOIN app.subjects u ON u.id=s.subject_id
    JOIN app.memberships m ON m.project_id=s.project_id AND m.subject_id=s.subject_id
    WHERE s.id=nullif(current_setting('app.session_id',true),'')::uuid
      AND s.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
      AND s.project_id=app.active_project() AND s.organization_id=app.active_org()
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND NOT u.disabled
      AND app.project_recovery_ready(s.project_id)
      AND required_scope=ANY(s.scopes)
      AND (s.oidc_identity_hash IS NULL OR EXISTS (
        SELECT 1 FROM app.external_identities e
        WHERE e.organization_id=s.organization_id AND e.subject_id=s.subject_id
          AND e.issuer=s.oidc_issuer AND e.identity_hash=s.oidc_identity_hash
      ))
      AND (required_scope<>'context:review' OR m.role='maintainer')
      AND (required_scope NOT IN ('context:publish','work:write') OR m.role IN ('contributor','maintainer'))
  );
$$;

CREATE OR REPLACE FUNCTION app.authenticate_oidc_token(
  token_digest text,
  token_issuer text,
  identity_hash text,
  requested_project uuid,
  requested_scopes text[],
  token_expiry timestamptz
) RETURNS TABLE (
  organization_id uuid, project_id uuid, subject_id uuid, session_id uuid, scopes text[]
) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE linked app.external_identities; existing app.sessions;
BEGIN
  IF NOT app.project_recovery_ready(requested_project)
    OR length(token_digest) <> 64 OR length(identity_hash) <> 64
    OR token_expiry <= clock_timestamp()
    OR token_expiry > clock_timestamp() + interval '1 hour'
    OR requested_scopes IS NULL
    OR requested_scopes && ARRAY['context:admin','context:review:any']::text[]
    OR NOT (requested_scopes <@ ARRAY['context:read','context:publish','context:review','work:write']::text[])
  THEN RETURN; END IF;

  SELECT e.* INTO linked FROM app.external_identities e
    JOIN app.projects p ON p.organization_id=e.organization_id AND p.id=requested_project
    JOIN app.subjects u ON u.organization_id=e.organization_id AND u.id=e.subject_id AND NOT u.disabled
    JOIN app.memberships m ON m.organization_id=e.organization_id AND m.project_id=p.id AND m.subject_id=e.subject_id
    WHERE e.issuer=token_issuer AND e.identity_hash=authenticate_oidc_token.identity_hash;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at,oidc_issuer,oidc_identity_hash)
    VALUES(gen_random_uuid(),linked.organization_id,requested_project,linked.subject_id,token_digest,
      requested_scopes,token_expiry,token_issuer,authenticate_oidc_token.identity_hash)
    ON CONFLICT(token_hash) DO NOTHING;
  SELECT s.* INTO existing FROM app.sessions s
    WHERE s.token_hash=authenticate_oidc_token.token_digest
      AND s.organization_id=linked.organization_id AND s.project_id=requested_project
      AND s.subject_id=linked.subject_id AND s.oidc_issuer=token_issuer
      AND s.oidc_identity_hash=authenticate_oidc_token.identity_hash
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp();
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT existing.organization_id, existing.project_id, existing.subject_id, existing.id, existing.scopes;
END;
$$;
REVOKE ALL ON FUNCTION app.authenticate_oidc_token(text,text,text,uuid,text[],timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.authenticate_oidc_token(text,text,text,uuid,text[],timestamptz) TO context_app;

CREATE OR REPLACE FUNCTION app.replay_deletion_ledger(requested_project uuid,batch_size integer DEFAULT 100)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  affected record;
  destination uuid;
  next_revision bigint;
  next_version integer;
  replayed integer := 0;
  gate_completed integer := 0;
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

  IF NOT EXISTS (
    SELECT 1 FROM app.deletion_ledger l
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
  ) THEN
    UPDATE app.project_recovery_gates SET state='ready',completed_at=clock_timestamp()
    WHERE project_id=requested_project AND state='pending';
    GET DIAGNOSTICS gate_completed=ROW_COUNT;
  END IF;
  IF replayed>0 OR gate_completed>0 THEN
    INSERT INTO app.operator_events(
      organization_id,project_id,target_id,operation,details
    )
    SELECT p.organization_id,p.id,p.id,'deletion.replay',
      jsonb_build_object('records_scrubbed',replayed,'recovery_gate_completed',gate_completed>0)
    FROM app.projects p WHERE p.id=requested_project;
  END IF;
  RETURN replayed;
END;
$$;
REVOKE ALL ON FUNCTION app.replay_deletion_ledger(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.replay_deletion_ledger(uuid,integer) TO context_worker;
