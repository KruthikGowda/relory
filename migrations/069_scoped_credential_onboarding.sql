-- New people can receive selected project memberships. Additional credentials
-- use the person's existing memberships and never re-enroll or promote them.
CREATE FUNCTION app.control_issue_credential(requested_id uuid,requested_subject uuid,requested_username text,requested_label text,requested_hash text,requested_role text,days integer,selected_projects uuid[])
RETURNS TABLE(id uuid,subject_id uuid,expires_at timestamptz,scopes text[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_column
DECLARE org uuid;actor uuid;expiry timestamptz;permissions text[];
BEGIN
 org:=app.control_organization();actor:=requested_subject;
 IF requested_id IS NULL OR requested_hash!~'^[a-f0-9]{64}$' OR length(trim(requested_label)) NOT BETWEEN 1 AND 80
 OR requested_role IS NULL OR requested_role NOT IN ('contributor','maintainer') OR days IS NULL OR days<1 OR days>30
 OR (requested_subject IS NOT NULL AND (requested_username IS NOT NULL OR selected_projects IS NOT NULL))
 OR (selected_projects IS NOT NULL AND cardinality(selected_projects) NOT BETWEEN 1 AND 12)
 THEN RAISE EXCEPTION 'invalid credential parameters' USING ERRCODE='22023';END IF;
 IF actor IS NULL THEN
  IF requested_username IS NULL OR requested_username!~'^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$'
  THEN RAISE EXCEPTION 'username required' USING ERRCODE='22023';END IF;
  IF selected_projects IS NOT NULL AND
   (SELECT count(*) FROM app.projects p WHERE p.organization_id=org AND p.id=ANY(selected_projects))<>cardinality(selected_projects)
  THEN RAISE EXCEPTION 'invalid project selection' USING ERRCODE='42501';END IF;
  actor:=gen_random_uuid();INSERT INTO app.subjects VALUES(actor,org,false);
  INSERT INTO app.operator_subject_profiles(organization_id,subject_id,display_name,username)VALUES(org,actor,requested_username,requested_username);
  INSERT INTO app.organization_memberships VALUES(org,actor,requested_role,selected_projects IS NULL,false);
  INSERT INTO app.memberships(organization_id,project_id,subject_id,role)
  SELECT org,p.id,actor,requested_role FROM app.projects p
  WHERE p.organization_id=org AND (selected_projects IS NULL OR p.id=ANY(selected_projects));
 ELSE
  IF NOT EXISTS(SELECT 1 FROM app.subjects u WHERE u.organization_id=org AND u.id=actor AND NOT u.disabled)
  OR NOT EXISTS(SELECT 1 FROM app.memberships m WHERE m.organization_id=org AND m.subject_id=actor)
  THEN RAISE EXCEPTION 'subject unavailable' USING ERRCODE='42501';END IF;
  INSERT INTO app.organization_memberships VALUES(org,actor,'reader',false,false)
  ON CONFLICT(organization_id,subject_id) DO NOTHING;
  IF EXISTS(SELECT 1 FROM app.organization_memberships m WHERE m.organization_id=org AND m.subject_id=actor AND m.disabled)
  THEN RAISE EXCEPTION 'organization membership disabled' USING ERRCODE='42501';END IF;
 END IF;
 permissions:=ARRAY['context:read','context:explore','context:publish','work:write'];
 IF requested_role='maintainer' THEN permissions:=array_append(permissions,'context:review');END IF;
 expiry:=clock_timestamp()+make_interval(days=>days);
 INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at,label)
 VALUES(requested_id,org,actor,requested_hash,permissions,expiry,trim(requested_label));
 INSERT INTO app.credential_control_events(organization_id,subject_id,credential_id,action,operator_role)
 VALUES(org,actor,requested_id,'issue',session_user);
 RETURN QUERY SELECT requested_id,actor,expiry,permissions;
END;$$;

REVOKE ALL ON FUNCTION app.control_issue_credential(uuid,uuid,text,text,text,text,integer,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.control_issue_credential(uuid,uuid,text,text,text,text,integer,uuid[]) TO context_control;

-- Keep older dashboard binaries operable during a schema-first rollout.
CREATE OR REPLACE FUNCTION app.control_issue_credential(
 requested_id uuid,requested_subject uuid,requested_username text,requested_label text,requested_hash text,requested_role text,days integer
)
RETURNS TABLE(id uuid,subject_id uuid,expires_at timestamptz,scopes text[])
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT * FROM app.control_issue_credential($1,$2,$3,$4,$5,$6,$7,NULL::uuid[]);
$$;
