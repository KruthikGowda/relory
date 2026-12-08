ALTER TABLE app.organization_credentials ADD COLUMN label text NOT NULL DEFAULT 'Pilot access'
 CHECK(length(trim(label)) BETWEEN 1 AND 80);
ALTER TABLE app.organization_credentials ADD COLUMN created_at timestamptz NOT NULL DEFAULT clock_timestamp();
DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='context_control') THEN
 CREATE ROLE context_control NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
END IF; END $$;
GRANT USAGE ON SCHEMA app TO context_control;
CREATE TABLE app.control_login_bindings(login_role name PRIMARY KEY,organization_id uuid NOT NULL REFERENCES app.organizations(id));
CREATE TABLE app.credential_control_events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,subject_id uuid NOT NULL,credential_id uuid NOT NULL,action text NOT NULL CHECK(action IN ('issue','revoke')),operator_role name NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TABLE app.organization_activity_events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,subject_id uuid NOT NULL,credential_id uuid NOT NULL REFERENCES app.organization_credentials(id),operation text NOT NULL CHECK(operation ~ '^[a-z_.]{1,64}$'),client_family text NOT NULL CHECK(client_family IN ('claude','codex','pi','chatgpt','other','unknown')),outcome text NOT NULL CHECK(outcome IN ('ok','denied','error')),created_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE INDEX activity_subject_time ON app.activity_events(organization_id,subject_id,created_at DESC);
CREATE INDEX organization_activity_credential ON app.organization_activity_events(credential_id,client_family,created_at);
CREATE INDEX organization_activity_window ON app.organization_activity_events(organization_id,created_at DESC);
REVOKE ALL ON app.control_login_bindings,app.credential_control_events,app.organization_activity_events FROM PUBLIC,context_app,context_worker,context_control;
CREATE FUNCTION app.control_organization() RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result uuid;BEGIN SELECT organization_id INTO result FROM app.control_login_bindings WHERE login_role=session_user;
 IF result IS NULL THEN RAISE EXCEPTION 'control binding required' USING ERRCODE='42501';END IF;RETURN result;END;$$;
REVOKE ALL ON FUNCTION app.control_organization() FROM PUBLIC;

CREATE FUNCTION app.control_bound_organization() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$ SELECT app.control_organization(); $$;
REVOKE ALL ON FUNCTION app.control_bound_organization() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.control_bound_organization() TO context_control;

CREATE FUNCTION app.control_credentials() RETURNS SETOF jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',c.id,'name',c.label,'subject_id',c.subject_id,'created_at',c.created_at,
 'expires_at',c.expires_at,'revoked_at',c.revoked_at,'scopes',c.scopes,
 'include_future_projects',m.include_future_projects,
 'connections',COALESCE((SELECT jsonb_agg(x) FROM (
  SELECT a.client_family,count(*)::integer AS calls,min(a.created_at) AS first_seen,max(a.created_at) AS last_seen
  FROM app.organization_activity_events a WHERE a.credential_id=c.id GROUP BY a.client_family
 ) x),'[]'::jsonb),
 'projects',COALESCE((SELECT jsonb_agg(x) FROM (
  SELECT p.id,p.name,count(a.id)::integer AS calls,max(a.created_at) AS last_seen
  FROM app.sessions s JOIN app.projects p ON p.id=s.project_id
  LEFT JOIN app.activity_events a ON a.session_id=s.id AND a.organization_id=c.organization_id
  WHERE s.organization_credential_id=c.id GROUP BY p.id,p.name
 ) x),'[]'::jsonb))
 FROM app.organization_credentials c JOIN app.organization_memberships m USING(organization_id,subject_id)
 WHERE c.organization_id=app.control_organization() ORDER BY c.created_at DESC,c.id LIMIT 200;
$$;
CREATE FUNCTION app.control_issue_credential(requested_id uuid,requested_subject uuid,requested_username text,requested_label text,requested_hash text,requested_role text,days integer)
RETURNS TABLE(id uuid,subject_id uuid,expires_at timestamptz,scopes text[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_column
DECLARE org uuid;actor uuid;expiry timestamptz;permissions text[];
BEGIN
 org:=app.control_organization();actor:=requested_subject;
 IF requested_id IS NULL OR requested_hash!~'^[a-f0-9]{64}$' OR length(trim(requested_label)) NOT BETWEEN 1 AND 80
 OR requested_role NOT IN ('contributor','maintainer') OR days IS NULL OR days<1 OR days>30
 THEN RAISE EXCEPTION 'invalid credential parameters' USING ERRCODE='22023';END IF;
 IF actor IS NULL THEN
  IF requested_username IS NULL OR requested_username!~'^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$'
  THEN RAISE EXCEPTION 'username required' USING ERRCODE='22023';END IF;
  actor:=gen_random_uuid();INSERT INTO app.subjects VALUES(actor,org,false);
  INSERT INTO app.operator_subject_profiles(organization_id,subject_id,display_name,username)VALUES(org,actor,requested_username,requested_username);
 ELSIF NOT EXISTS(SELECT 1 FROM app.subjects u WHERE u.organization_id=org AND u.id=actor AND NOT u.disabled)
 THEN RAISE EXCEPTION 'subject not found' USING ERRCODE='42501';END IF;
 INSERT INTO app.organization_memberships VALUES(org,actor,requested_role,true,false)
 ON CONFLICT(organization_id,subject_id)DO UPDATE SET role=CASE WHEN app.organization_memberships.role='maintainer' OR excluded.role='maintainer' THEN 'maintainer' ELSE 'contributor' END,include_future_projects=true,disabled=false;
 INSERT INTO app.memberships(organization_id,project_id,subject_id,role)
 SELECT org,p.id,actor,requested_role FROM app.projects p WHERE p.organization_id=org
 ON CONFLICT(project_id,subject_id)DO UPDATE SET role=CASE WHEN app.memberships.role='maintainer' OR excluded.role='maintainer' THEN 'maintainer' ELSE 'contributor' END;
 permissions:=ARRAY['context:read','context:explore','context:publish','work:write'];
 IF requested_role='maintainer' THEN permissions:=array_append(permissions,'context:review');END IF;
 expiry:=clock_timestamp()+make_interval(days=>days);
 INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at,label)
 VALUES(requested_id,org,actor,requested_hash,permissions,expiry,trim(requested_label));
 INSERT INTO app.credential_control_events(organization_id,subject_id,credential_id,action,operator_role)
 VALUES(org,actor,requested_id,'issue',session_user);
 RETURN QUERY SELECT requested_id,actor,expiry,permissions;
END;$$;
CREATE FUNCTION app.control_revoke_credential(requested_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c app.organization_credentials;BEGIN
 UPDATE app.organization_credentials SET revoked_at=coalesce(revoked_at,clock_timestamp())
 WHERE id=requested_id AND organization_id=app.control_organization() RETURNING * INTO c;
 IF NOT FOUND THEN RETURN false;END IF;
 INSERT INTO app.credential_control_events(organization_id,subject_id,credential_id,action,operator_role)
 VALUES(c.organization_id,c.subject_id,c.id,'revoke',session_user);RETURN true;END;$$;
CREATE FUNCTION app.record_organization_activity(requested_id uuid,requested_operation text,requested_family text,requested_outcome text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 INSERT INTO app.organization_activity_events(organization_id,subject_id,credential_id,operation,client_family,outcome)
 SELECT c.organization_id,c.subject_id,c.id,requested_operation,requested_family,requested_outcome
 FROM app.organization_credentials c WHERE c.id=requested_id AND app.organization_credential_live(c.id);
$$;
REVOKE ALL ON FUNCTION app.control_credentials(),app.control_issue_credential(uuid,uuid,text,text,text,text,integer),app.control_revoke_credential(uuid),app.record_organization_activity(uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.control_credentials(),app.control_issue_credential(uuid,uuid,text,text,text,text,integer),app.control_revoke_credential(uuid) TO context_control;
GRANT EXECUTE ON FUNCTION app.record_organization_activity(uuid,text,text,text) TO context_app;
CREATE FUNCTION app.health_ready_064() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_063() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='064_named_credential_control')
 AND to_regclass('app.control_login_bindings') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.health_ready_064() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_064() TO context_app;
