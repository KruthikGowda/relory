-- External identity links store only a digest of the issuer subject identifier.
CREATE TABLE app.external_identities (
  organization_id uuid NOT NULL,
  issuer text NOT NULL CHECK (octet_length(issuer) <= 512),
  identity_hash text NOT NULL CHECK (length(identity_hash) = 64),
  subject_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (issuer, identity_hash),
  FOREIGN KEY (organization_id, subject_id) REFERENCES app.subjects(organization_id, id)
);
REVOKE ALL ON app.external_identities FROM PUBLIC, context_app;
CREATE TABLE app.external_identity_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  issuer text NOT NULL,
  identity_hash text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('linked','unlinked')),
  actor_db_role text NOT NULL DEFAULT session_user,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id, subject_id) REFERENCES app.subjects(organization_id, id)
);
REVOKE ALL ON app.external_identity_events FROM PUBLIC, context_app;
ALTER TABLE app.sessions ADD COLUMN oidc_issuer text;
ALTER TABLE app.sessions ADD COLUMN oidc_identity_hash text;
ALTER TABLE app.sessions ADD CONSTRAINT sessions_oidc_identity_pair
  CHECK ((oidc_issuer IS NULL) = (oidc_identity_hash IS NULL));

CREATE OR REPLACE FUNCTION app.authenticate_token(digest text) RETURNS TABLE (
  organization_id uuid, project_id uuid, subject_id uuid, session_id uuid, scopes text[]
) LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT s.organization_id,s.project_id,s.subject_id,s.id,s.scopes
  FROM app.sessions s JOIN app.subjects u ON u.id=s.subject_id
  JOIN app.memberships m ON m.project_id=s.project_id AND m.subject_id=s.subject_id
  WHERE s.token_hash=digest AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    AND NOT u.disabled AND (s.oidc_identity_hash IS NULL OR EXISTS (
      SELECT 1 FROM app.external_identities e
      WHERE e.organization_id=s.organization_id AND e.subject_id=s.subject_id
        AND e.issuer=s.oidc_issuer AND e.identity_hash=s.oidc_identity_hash
    ));
$$;

CREATE OR REPLACE FUNCTION app.live_session(required_scope text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.sessions s JOIN app.subjects u ON u.id=s.subject_id
    JOIN app.memberships m ON m.project_id=s.project_id AND m.subject_id=s.subject_id
    WHERE s.id=nullif(current_setting('app.session_id',true),'')::uuid
      AND s.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
      AND s.project_id=app.active_project() AND s.organization_id=app.active_org()
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND NOT u.disabled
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

-- Called only after the API has cryptographically verified issuer, audience and expiry.
-- The function binds that access token to an already provisioned organization identity and live project membership.
CREATE FUNCTION app.authenticate_oidc_token(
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
  IF length(token_digest) <> 64 OR length(identity_hash) <> 64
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
