-- Restricted records are readable only in their owning project by a session
-- explicitly granted both ordinary read and trusted-local restricted-read scopes.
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

DROP POLICY changes_read ON app.changes;
CREATE POLICY changes_read ON app.changes FOR SELECT USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND app.live_session('context:read')
  AND (NOT restricted OR app.live_session('context:read_restricted'))
);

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
    OR requested_scopes && ARRAY['context:admin','context:review:any']::text[]
    OR NOT (requested_scopes <@ ARRAY[
      'context:read','context:read_restricted','context:publish','context:review','work:write'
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

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='048_trusted_local_restricted_reads'
    )
    AND EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='047_idempotent_work_announcement'
    )
    AND EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='046_gitlab_only_provider_credentials'
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid='app.source_registry'::regclass
        AND conname='source_provider_credentials_gitlab_only' AND convalidated
    )
    AND to_regclass('app.work_leases_announce_idempotency') IS NOT NULL
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.context_change_fanout_outbox') IS NOT NULL
    AND to_regprocedure('app.worker_dispatch_context_fanout(uuid,integer,integer)') IS NOT NULL
    AND to_regprocedure('app.worker_context_fanout_backlog(uuid)') IS NOT NULL
    AND to_regprocedure('app.project_shared_context_delivery()') IS NOT NULL
    AND to_regprocedure('app.project_agent_contract_sharing_enabled()') IS NOT NULL
    AND to_regprocedure('app.can_auto_accept_agent_contract(uuid)') IS NOT NULL
    AND to_regprocedure('app.search_project_ids()') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND to_regprocedure('app.project_source_context_access()') IS NOT NULL
    AND to_regprocedure('app.project_source_reconciliation_status()') IS NOT NULL
    AND to_regprocedure('app.worker_record_gitlab_snapshot(uuid,text,boolean)') IS NOT NULL
    AND to_regprocedure('app.can_read_project(uuid,text,text,text,boolean,boolean,uuid)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='projects' AND column_name='share_agent_contracts'
    );
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
