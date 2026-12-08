ALTER TABLE app.sessions ADD COLUMN source_publisher boolean NOT NULL DEFAULT false;
ALTER TABLE app.sessions ADD CONSTRAINT sessions_source_publisher_not_oidc
  CHECK (NOT source_publisher OR oidc_identity_hash IS NULL);

CREATE FUNCTION app.source_publisher_session() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.sessions s
    WHERE s.id=nullif(current_setting('app.session_id',true),'')::uuid
      AND s.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
      AND s.project_id=app.active_project() AND s.organization_id=app.active_org()
      AND s.source_publisher AND s.oidc_identity_hash IS NULL
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      AND 'context:publish'=ANY(s.scopes) AND app.live_session('context:publish')
  );
$$;
REVOKE ALL ON FUNCTION app.source_publisher_session() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_publisher_session() TO context_app;

CREATE FUNCTION app.project_contract_sharing_enabled() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT COALESCE((
    SELECT p.share_contracts FROM app.projects p
    WHERE p.id=app.active_project() AND p.organization_id=app.active_org()
      AND app.live_session('context:publish')
  ),false);
$$;
REVOKE ALL ON FUNCTION app.project_contract_sharing_enabled() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.project_contract_sharing_enabled() TO context_app;

CREATE FUNCTION app.can_auto_accept_source_record(requested_record uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.source_publisher_session() AND app.project_contract_sharing_enabled() AND EXISTS (
    SELECT 1 FROM app.source_record_lineage l
    WHERE l.record_id=requested_record AND l.organization_id=app.active_org()
      AND l.project_id=app.active_project()
  );
$$;
REVOKE ALL ON FUNCTION app.can_auto_accept_source_record(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_auto_accept_source_record(uuid) TO context_app;

DROP POLICY record_update ON app.records;
CREATE POLICY record_update ON app.records FOR UPDATE USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND (app.live_session('context:publish') OR app.live_session('context:review'))
) WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND ((state='proposed' AND audience='project' AND app.live_session('context:publish'))
    OR app.live_session('context:review')
    OR (state='accepted' AND audience='consumers' AND app.can_auto_accept_source_record(id)))
);

GRANT UPDATE ON app.record_versions TO context_app;
CREATE POLICY version_auto_accept_update ON app.record_versions FOR UPDATE USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND app.can_auto_accept_source_record(record_id)
  AND version=(SELECT r.current_version FROM app.records r WHERE r.id=record_id)
) WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND state='accepted' AND app.can_auto_accept_source_record(record_id)
);

CREATE OR REPLACE FUNCTION app.source_candidate_source(requested_source uuid)
RETURNS TABLE (project_id uuid,source_ref text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  RETURN QUERY SELECT s.project_id,s.source_ref FROM app.source_registry s
    WHERE s.id=requested_source AND s.source_type='gitlab_project' AND s.state='registered'
      AND s.organization_id=app.active_org() AND s.project_id=app.active_project()
      AND app.source_publisher_session()
    FOR SHARE OF s;
END;
$$;
REVOKE ALL ON FUNCTION app.source_candidate_source(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_candidate_source(uuid) TO context_app;

CREATE OR REPLACE FUNCTION app.link_source_record(requested_source uuid, requested_record uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE inserted_rows integer;
BEGIN
  IF NOT app.source_publisher_session() THEN RAISE EXCEPTION 'forbidden'; END IF;
  INSERT INTO app.source_record_lineage(organization_id,project_id,source_id,record_id)
  SELECT app.active_org(),app.active_project(),s.id,r.id
  FROM app.source_registry s JOIN app.records r ON r.id=requested_record
    AND r.organization_id=s.organization_id AND r.project_id=s.project_id
    AND r.state='proposed' AND r.audience='project'
  WHERE s.id=requested_source AND s.organization_id=app.active_org()
    AND s.project_id=app.active_project() AND s.source_type='gitlab_project'
    AND s.state='registered'
    AND EXISTS (SELECT 1 FROM app.receipts receipt
      WHERE receipt.organization_id=app.active_org() AND receipt.project_id=app.active_project()
        AND receipt.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
        AND receipt.operation='propose_source' AND receipt.result->>'id'=requested_record::text)
  ON CONFLICT (source_id,record_id) DO NOTHING;
  GET DIAGNOSTICS inserted_rows=ROW_COUNT;
  IF inserted_rows=1 OR EXISTS (SELECT 1 FROM app.source_record_lineage l
    WHERE l.source_id=requested_source AND l.record_id=requested_record
      AND l.organization_id=app.active_org() AND l.project_id=app.active_project()) THEN RETURN true; END IF;
  RAISE EXCEPTION 'source record link denied';
END;
$$;
REVOKE ALL ON FUNCTION app.link_source_record(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.link_source_record(uuid,uuid) TO context_app;

DROP FUNCTION app.authenticate_token(text);
CREATE FUNCTION app.authenticate_token(digest text) RETURNS TABLE (
  organization_id uuid,project_id uuid,subject_id uuid,session_id uuid,scopes text[],source_publisher boolean
) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.organization_id,s.project_id,s.subject_id,s.id,s.scopes,s.source_publisher
  FROM app.sessions s JOIN app.subjects u ON u.id=s.subject_id
  JOIN app.memberships m ON m.project_id=s.project_id AND m.subject_id=s.subject_id
  WHERE s.token_hash=digest AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    AND NOT u.disabled AND app.project_recovery_ready(s.project_id)
    AND (s.oidc_identity_hash IS NULL OR EXISTS (
      SELECT 1 FROM app.external_identities e WHERE e.organization_id=s.organization_id
        AND e.subject_id=s.subject_id AND e.issuer=s.oidc_issuer AND e.identity_hash=s.oidc_identity_hash));
$$;
REVOKE ALL ON FUNCTION app.authenticate_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.authenticate_token(text) TO context_app;

DROP FUNCTION app.authenticate_oidc_token(text,text,text,uuid,text[],timestamptz);
CREATE FUNCTION app.authenticate_oidc_token(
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
