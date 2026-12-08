-- Explicit discovery requires a separately granted scope and live target membership.
CREATE FUNCTION app.authorized_exploration_project(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT current_setting('app.discovery_mode',true)='authorized_projects'
   AND app.live_session('context:read') AND app.live_session('context:explore')
   AND NOT app.source_publisher_session()
   AND EXISTS(SELECT 1 FROM app.memberships m JOIN app.projects p
     ON p.organization_id=m.organization_id AND p.id=m.project_id
     WHERE m.organization_id=app.active_org() AND m.project_id=target
       AND m.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
       AND app.project_recovery_ready(p.id));
$$;
REVOKE ALL ON FUNCTION app.authorized_exploration_project(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.authorized_exploration_project(uuid) TO context_app;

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
  SELECT CASE WHEN is_restricted THEN
    owner_project=app.active_project()
    AND app.live_session('context:read')
    AND app.live_session('context:read_restricted')
  ELSE
    app.live_session('context:read')
    AND (
      owner_project=app.active_project() OR (
        app.authorized_exploration_project(owner_project) AND record_state='accepted'
      ) OR (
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
    )
  END;
$$;
REVOKE ALL ON FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean,uuid) TO context_app;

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
    UNION
    SELECT m.project_id FROM app.memberships m
    WHERE m.organization_id=app.active_org()
      AND app.authorized_exploration_project(m.project_id)
  ) candidate;
$$;
REVOKE ALL ON FUNCTION app.search_project_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.search_project_ids() TO context_app;

CREATE OR REPLACE FUNCTION app.authenticate_oidc_token(
  token_digest text,token_issuer text,identity_hash text,requested_project uuid,
  requested_scopes text[],token_expiry timestamptz
) RETURNS TABLE (
  organization_id uuid,project_id uuid,subject_id uuid,session_id uuid,scopes text[],source_publisher boolean
) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE linked app.external_identities; existing app.sessions;
BEGIN
  IF NOT app.project_recovery_ready(requested_project) OR length(token_digest)<>64
    OR length(identity_hash)<>64 OR token_expiry<=clock_timestamp()
    OR token_expiry>clock_timestamp()+interval '1 hour' OR requested_scopes IS NULL
    OR requested_scopes && ARRAY['context:admin','context:review:any','context:read_restricted']::text[]
    OR NOT (requested_scopes <@ ARRAY[
      'context:read','context:explore','context:publish','context:review','work:write'
    ]::text[])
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
  SELECT s.* INTO existing FROM app.sessions s WHERE s.token_hash=authenticate_oidc_token.token_digest
    AND s.organization_id=linked.organization_id AND s.project_id=requested_project
    AND s.subject_id=linked.subject_id AND s.oidc_issuer=token_issuer
    AND s.oidc_identity_hash=authenticate_oidc_token.identity_hash
    AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp();
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT existing.organization_id,existing.project_id,existing.subject_id,existing.id,existing.scopes,false;
END;
$$;
REVOKE ALL ON FUNCTION app.authenticate_oidc_token(text,text,text,uuid,text[],timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.authenticate_oidc_token(text,text,text,uuid,text[],timestamptz) TO context_app;

CREATE FUNCTION app.health_ready_057() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_054()
   AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='057_authorized_project_exploration')
   AND to_regclass('app.activity_events') IS NOT NULL
   AND to_regprocedure('app.authorized_exploration_project(uuid)') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.health_ready_057() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_057() TO context_app;
