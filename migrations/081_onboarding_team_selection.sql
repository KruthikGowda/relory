ALTER TABLE app.access_requests ADD COLUMN approved_team_id uuid;
ALTER TABLE app.access_requests ADD FOREIGN KEY (organization_id,approved_team_id)
 REFERENCES app.handoff_teams(organization_id,id);

CREATE FUNCTION app.control_onboarding_teams() RETURNS TABLE(id uuid,label text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT t.id,t.label FROM app.handoff_teams t
 WHERE t.organization_id=app.control_organization()
 ORDER BY lower(t.label),t.slug;
$$;

CREATE OR REPLACE FUNCTION app.control_access_requests() RETURNS SETOF jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('id',r.id,'username',r.username,'display_name',r.display_name,
  'pairing_code',upper(left(r.proof_hash,10)),'created_at',r.created_at,'expires_at',r.expires_at,
  'state',r.state,'team_id',r.approved_team_id))
 FROM app.access_requests r WHERE r.organization_id=app.control_organization()
 AND r.expires_at>clock_timestamp() ORDER BY r.created_at DESC LIMIT 100;
$$;

CREATE FUNCTION app.control_decide_access(requested_id uuid,pairing_code text,decision jsonb,selected_team uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization();
BEGIN
 IF selected_team IS NOT NULL AND (decision IS NULL OR NOT EXISTS(
   SELECT 1 FROM app.handoff_teams t WHERE t.organization_id=org AND t.id=selected_team
 )) THEN
  RAISE EXCEPTION 'team unavailable' USING ERRCODE='PT081';
 END IF;
 UPDATE app.access_requests r
 SET approval=decision,approved_team_id=selected_team,state=CASE WHEN decision IS NULL THEN 'denied' ELSE 'approved' END
 WHERE r.organization_id=org AND r.id=requested_id AND upper(left(r.proof_hash,10))=pairing_code
 AND expires_at>clock_timestamp() AND state IN ('pending','approved');
 RETURN FOUND;
END; $$;

CREATE OR REPLACE FUNCTION app.control_decide_access(requested_id uuid,pairing_code text,decision jsonb)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.control_decide_access(requested_id,pairing_code,decision,NULL);
$$;

-- Keep the established proof validation, credential issuance and retry contract.
-- The operator's selection and the newly issued identity are joined in the
-- same transaction. Failure to assign rolls back the claim and credential.
ALTER FUNCTION app.control_claim_access(uuid,text,text) RENAME TO control_claim_access_without_team;
REVOKE ALL ON FUNCTION app.control_claim_access_without_team(uuid,text,text) FROM context_control;

CREATE FUNCTION app.control_claim_access(requested_id uuid,proof text,credential_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization(); selected_team uuid; person uuid; result jsonb;
BEGIN
 SELECT CASE WHEN r.state='approved' THEN r.approved_team_id END INTO selected_team FROM app.access_requests r
 WHERE r.organization_id=org AND r.id=requested_id AND r.proof_hash=proof
 AND r.expires_at>clock_timestamp() FOR UPDATE;
 result:=app.control_claim_access_without_team(requested_id,proof,credential_hash);
 IF selected_team IS NOT NULL AND result->>'state'='claimed' THEN
  SELECT c.subject_id INTO person FROM app.organization_credentials c
  WHERE c.organization_id=org AND c.id=requested_id;
  IF NOT app.assign_handoff_team_member(selected_team,person) THEN
   RAISE EXCEPTION 'team assignment unavailable' USING ERRCODE='PT081';
  END IF;
 END IF;
 RETURN result;
END; $$;
REVOKE ALL ON FUNCTION app.control_onboarding_teams(),app.control_decide_access(uuid,text,jsonb,uuid),
 app.control_claim_access(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.control_onboarding_teams(),app.control_decide_access(uuid,text,jsonb,uuid),
 app.control_claim_access(uuid,text,text) TO context_control;
