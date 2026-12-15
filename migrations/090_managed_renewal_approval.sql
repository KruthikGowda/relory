-- Only the verified operator decision may select renewal. Keep team assignment and issuance atomic.
CREATE OR REPLACE FUNCTION app.control_claim_access(requested_id uuid,proof text,credential_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization(); selected_team uuid; enable_renewal boolean; person uuid; result jsonb;
BEGIN
 SELECT CASE WHEN r.state='approved' THEN r.approved_team_id END,
   r.state='approved' AND r.approval @> '{"auto_renew":true,"days":30}'::jsonb
 INTO selected_team,enable_renewal FROM app.access_requests r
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
 -- A retry of a claimed request cannot move the approval deadline.
 IF enable_renewal AND result->>'state'='claimed' THEN
  WITH enabled AS (
   UPDATE app.organization_credentials c SET renew_until=c.created_at+interval '90 days'
   WHERE c.organization_id=org AND c.id=requested_id AND c.renew_until IS NULL
    AND app.organization_credential_live(c.id,'context:read')
   RETURNING c.organization_id,c.subject_id,c.id
  )
  INSERT INTO app.credential_control_events(organization_id,subject_id,credential_id,action,operator_role)
  SELECT organization_id,subject_id,id,'renewal_enable',session_user FROM enabled;
  IF NOT FOUND THEN RAISE EXCEPTION 'renewal unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 RETURN result;
END; $$;

CREATE OR REPLACE FUNCTION app.control_credentials() RETURNS SETOF jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',c.id,'name',c.label,'subject_id',c.subject_id,'created_at',c.created_at,
 'expires_at',c.expires_at,'renew_until',c.renew_until,'revoked_at',c.revoked_at,'scopes',c.scopes,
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

CREATE FUNCTION app.health_ready_090() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_089() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='090_managed_renewal_approval');
$$;
REVOKE ALL ON FUNCTION app.health_ready_090() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_090() TO context_app;
