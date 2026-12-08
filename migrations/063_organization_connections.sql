-- One person/organization credential, independently authorized project sessions.
-- These tables remain operator-only. Agents cannot grant membership or select ACLs.
CREATE TABLE app.organization_memberships (
 organization_id uuid NOT NULL,subject_id uuid NOT NULL,
 role text NOT NULL CHECK(role IN ('reader','contributor','maintainer')),
 include_future_projects boolean NOT NULL DEFAULT false,
 disabled boolean NOT NULL DEFAULT false,
 PRIMARY KEY(organization_id,subject_id),
 FOREIGN KEY(organization_id,subject_id) REFERENCES app.subjects(organization_id,id)
);
CREATE TABLE app.organization_credentials (
 id uuid PRIMARY KEY,organization_id uuid NOT NULL,subject_id uuid NOT NULL,
 token_hash text NOT NULL UNIQUE CHECK(length(token_hash)=64),
 scopes text[] NOT NULL CHECK(scopes<@ARRAY['context:read','context:explore','context:publish','context:review','work:write']::text[]),
 expires_at timestamptz NOT NULL,revoked_at timestamptz,
 FOREIGN KEY(organization_id,subject_id) REFERENCES app.organization_memberships(organization_id,subject_id)
);
ALTER TABLE app.sessions ADD COLUMN organization_credential_id uuid REFERENCES app.organization_credentials(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX organization_project_session ON app.sessions(organization_credential_id,project_id)
 WHERE organization_credential_id IS NOT NULL;
CREATE TABLE app.organization_host_bindings (
 credential_id uuid NOT NULL REFERENCES app.organization_credentials(id) ON DELETE CASCADE,
 host_key text NOT NULL CHECK(length(host_key)=64),project_id uuid NOT NULL REFERENCES app.projects(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(credential_id,host_key)
);
REVOKE ALL ON app.organization_memberships,app.organization_credentials,app.organization_host_bindings FROM PUBLIC,context_app,context_worker;

CREATE FUNCTION app.enroll_organization_projects() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 INSERT INTO app.memberships(organization_id,project_id,subject_id,role)
 SELECT NEW.organization_id,NEW.id,m.subject_id,m.role FROM app.organization_memberships m
 WHERE m.organization_id=NEW.organization_id AND m.include_future_projects AND NOT m.disabled
 ON CONFLICT(project_id,subject_id) DO NOTHING;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION app.enroll_organization_projects() FROM PUBLIC;
CREATE TRIGGER organization_project_enrollment AFTER INSERT ON app.projects
 FOR EACH ROW EXECUTE FUNCTION app.enroll_organization_projects();

CREATE FUNCTION app.organization_credential_live(requested_id uuid,required_scope text DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM app.organization_credentials c
 JOIN app.organization_memberships m USING(organization_id,subject_id)
 JOIN app.subjects s ON s.organization_id=c.organization_id AND s.id=c.subject_id
 WHERE c.id=requested_id AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp()
 AND NOT m.disabled AND NOT s.disabled
 AND (required_scope IS NULL OR required_scope=ANY(c.scopes)));
$$;
REVOKE ALL ON FUNCTION app.organization_credential_live(uuid,text) FROM PUBLIC;

CREATE FUNCTION app.authenticate_organization_token(digest text)
RETURNS TABLE(organization_id uuid,subject_id uuid,credential_id uuid,scopes text[])
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT c.organization_id,c.subject_id,c.id,c.scopes FROM app.organization_credentials c
 WHERE c.token_hash=digest AND app.organization_credential_live(c.id,'context:read');
$$;
REVOKE ALL ON FUNCTION app.authenticate_organization_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.authenticate_organization_token(text) TO context_app;

CREATE FUNCTION app.organization_projects(requested_credential uuid,after_id uuid DEFAULT NULL,result_limit integer DEFAULT 20,exact_name text DEFAULT NULL)
RETURNS TABLE(id uuid,name text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT p.id,p.name FROM app.organization_credentials c
 JOIN app.memberships m ON m.organization_id=c.organization_id AND m.subject_id=c.subject_id
 JOIN app.projects p ON p.organization_id=m.organization_id AND p.id=m.project_id
 WHERE c.id=requested_credential AND app.organization_credential_live(c.id,'context:read')
 AND app.project_recovery_ready(p.id) AND (after_id IS NULL OR p.id>after_id)
 AND (exact_name IS NULL OR lower(p.name)=lower(exact_name))
 ORDER BY p.id LIMIT least(greatest(result_limit,1),51);
$$;
REVOKE ALL ON FUNCTION app.organization_projects(uuid,uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.organization_projects(uuid,uuid,integer,text) TO context_app;

CREATE FUNCTION app.bind_organization_project(requested_credential uuid,requested_project uuid,requested_host text DEFAULT NULL)
RETURNS TABLE(organization_id uuid,project_id uuid,subject_id uuid,session_id uuid,scopes text[],source_publisher boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_column
DECLARE c app.organization_credentials;existing app.sessions;bound_project uuid;
BEGIN
 SELECT x.* INTO c FROM app.organization_credentials x
 WHERE x.id=requested_credential AND app.organization_credential_live(x.id,'context:read');
 IF NOT FOUND OR NOT app.project_recovery_ready(requested_project) OR NOT EXISTS(
 SELECT 1 FROM app.memberships m WHERE m.organization_id=c.organization_id
 AND m.project_id=requested_project AND m.subject_id=c.subject_id) THEN RETURN; END IF;
 IF requested_host IS NOT NULL THEN
  IF length(requested_host)<>64 THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(requested_credential::text,63));
  SELECT b.project_id INTO bound_project FROM app.organization_host_bindings b
  WHERE b.credential_id=requested_credential AND b.host_key=requested_host;
  IF FOUND AND bound_project<>requested_project THEN
   RAISE EXCEPTION 'fresh host session required' USING ERRCODE='22023';
  END IF;
  IF bound_project IS NULL THEN
   DELETE FROM app.organization_host_bindings WHERE credential_id=requested_credential
   AND created_at<clock_timestamp()-interval '7 days';
   IF (SELECT count(*) FROM app.organization_host_bindings WHERE credential_id=requested_credential)>=1000
   THEN RAISE EXCEPTION 'host capacity' USING ERRCODE='54000'; END IF;
   INSERT INTO app.organization_host_bindings VALUES(requested_credential,requested_host,requested_project,clock_timestamp());
  END IF;
 END IF;
 INSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at,organization_credential_id)
 VALUES(gen_random_uuid(),c.organization_id,requested_project,c.subject_id,
 md5('org-child:'||c.id::text||requested_project::text)||md5(gen_random_uuid()::text),c.scopes,c.expires_at,c.id)
 ON CONFLICT(organization_credential_id,project_id) WHERE organization_credential_id IS NOT NULL
 DO UPDATE SET scopes=excluded.scopes,expires_at=excluded.expires_at;
 SELECT s.* INTO existing FROM app.sessions s WHERE s.organization_credential_id=c.id AND s.project_id=requested_project;
 IF existing.revoked_at IS NOT NULL THEN RETURN; END IF;
 RETURN QUERY SELECT c.organization_id,requested_project,c.subject_id,existing.id,c.scopes,false;
END; $$;
REVOKE ALL ON FUNCTION app.bind_organization_project(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.bind_organization_project(uuid,uuid,text) TO context_app;

CREATE FUNCTION app.organization_bound_project(requested_credential uuid,requested_host text DEFAULT NULL,requested_task uuid DEFAULT NULL)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT candidate.project_id FROM (
 SELECT b.project_id FROM app.organization_host_bindings b
 WHERE b.credential_id=requested_credential AND b.host_key=requested_host
 UNION SELECT t.project_id FROM app.lifecycle_tasks t JOIN app.sessions s ON s.id=t.session_id
 WHERE s.organization_credential_id=requested_credential AND t.id=requested_task
 ) candidate WHERE app.organization_credential_live(requested_credential,'context:read') LIMIT 1;
$$;
REVOKE ALL ON FUNCTION app.organization_bound_project(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.organization_bound_project(uuid,text,uuid) TO context_app;

-- Parent revocation/expiry and reduced scopes apply even to an already-bound SQL principal.
CREATE OR REPLACE FUNCTION app.live_session(required_scope text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM app.sessions s JOIN app.subjects u ON u.id=s.subject_id
 JOIN app.memberships m ON m.project_id=s.project_id AND m.subject_id=s.subject_id
 WHERE s.id=nullif(current_setting('app.session_id',true),'')::uuid
 AND s.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
 AND s.project_id=app.active_project() AND s.organization_id=app.active_org()
 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND NOT u.disabled
 AND app.project_recovery_ready(s.project_id) AND required_scope=ANY(s.scopes)
 AND (s.organization_credential_id IS NULL OR app.organization_credential_live(s.organization_credential_id,required_scope))
 AND (s.oidc_identity_hash IS NULL OR EXISTS(SELECT 1 FROM app.external_identities e
 WHERE e.organization_id=s.organization_id AND e.subject_id=s.subject_id
 AND e.issuer=s.oidc_issuer AND e.identity_hash=s.oidc_identity_hash))
 AND (required_scope<>'context:review' OR m.role='maintainer')
 AND (required_scope NOT IN ('context:publish','work:write') OR m.role IN ('contributor','maintainer')));
$$;
CREATE FUNCTION app.health_ready_063() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_062() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='063_organization_connections')
 AND to_regclass('app.organization_credentials') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.health_ready_063() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_063() TO context_app;
