-- Give operators a live, exact username match when they review an access request.
CREATE OR REPLACE FUNCTION app.control_access_requests() RETURNS SETOF jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('id',r.id,'username',r.username,'display_name',r.display_name,
  'pairing_code',upper(left(r.proof_hash,10)),'created_at',r.created_at,'expires_at',r.expires_at,
  'state',r.state,'team_id',r.approved_team_id,
  'existing_profile',CASE WHEN p.subject_id IS NOT NULL THEN jsonb_build_object(
    'id',p.subject_id,'display_name',p.display_name,'username',p.username,
    'disabled',s.disabled OR coalesce(m.disabled,false),'include_future_projects',coalesce(m.include_future_projects,false),
    'memberships',coalesce(scope.projects,'[]'::jsonb),'memberships_truncated',scope.truncated
  ) END,
  'approval_needs_repair',p.subject_id IS NOT NULL AND r.state='approved'
    AND r.approval->>'subject_id' IS NULL AND lower(r.approval->>'username')=lower(p.username)))
 FROM app.access_requests r
 LEFT JOIN app.operator_subject_profiles p ON p.organization_id=r.organization_id AND p.identity_provider='local'
   AND lower(p.username)=lower(r.username)
 LEFT JOIN app.subjects s ON s.organization_id=p.organization_id AND s.id=p.subject_id
 LEFT JOIN app.organization_memberships m ON m.organization_id=p.organization_id AND m.subject_id=p.subject_id
 LEFT JOIN LATERAL (
   SELECT jsonb_agg(jsonb_build_object('project_id',x.id,'project_name',x.name,'role',x.role)
     ORDER BY x.name,x.id) FILTER (WHERE x.position<=100) AS projects,
     count(*)>100 AS truncated
   FROM (
     SELECT j.id,j.name,b.role,row_number() OVER (ORDER BY j.name,j.id) AS position
     FROM app.memberships b JOIN app.projects j ON j.organization_id=b.organization_id AND j.id=b.project_id
     WHERE b.organization_id=p.organization_id AND b.subject_id=p.subject_id
     ORDER BY j.name,j.id LIMIT 101
   ) x
 ) scope ON p.subject_id IS NOT NULL
 WHERE r.organization_id=app.control_organization() AND r.expires_at>clock_timestamp()
 ORDER BY r.created_at DESC LIMIT 100;
$$;

CREATE OR REPLACE FUNCTION app.control_decide_access(requested_id uuid,pairing_code text,decision jsonb,selected_team uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization();
BEGIN
 PERFORM 1 FROM app.access_requests r WHERE r.organization_id=org AND r.id=requested_id
  AND upper(left(r.proof_hash,10))=pairing_code AND r.expires_at>clock_timestamp()
  AND r.state IN ('pending','approved') FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 IF selected_team IS NOT NULL AND (decision IS NULL OR NOT EXISTS(
   SELECT 1 FROM app.handoff_teams t WHERE t.organization_id=org AND t.id=selected_team
 )) THEN RAISE EXCEPTION 'team unavailable' USING ERRCODE='PT081'; END IF;
 IF decision IS NOT NULL THEN
  IF decision->>'subject_id' IS NULL AND EXISTS (
   SELECT 1 FROM app.operator_subject_profiles p WHERE p.organization_id=org AND p.identity_provider='local'
     AND lower(p.username)=lower(decision->>'username')
  ) THEN RAISE EXCEPTION 'username unavailable' USING ERRCODE='23505'; END IF;
  IF decision->>'subject_id' IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM app.subjects s LEFT JOIN app.organization_memberships m
     ON m.organization_id=s.organization_id AND m.subject_id=s.id
   WHERE s.organization_id=org AND s.id=(decision->>'subject_id')::uuid AND NOT s.disabled
     AND NOT coalesce(m.disabled,false) AND EXISTS (
       SELECT 1 FROM app.memberships b WHERE b.organization_id=org AND b.subject_id=s.id
     )
  ) THEN RAISE EXCEPTION 'subject unavailable' USING ERRCODE='42501'; END IF;
 END IF;
 UPDATE app.access_requests r
 SET approval=decision,approved_team_id=selected_team,state=CASE WHEN decision IS NULL THEN 'denied' ELSE 'approved' END
 WHERE r.organization_id=org AND r.id=requested_id;
 RETURN true;
END; $$;

CREATE FUNCTION app.health_ready_085() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
 SELECT app.health_ready_084() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='085_onboarding_identity_review');
$$;
REVOKE ALL ON FUNCTION app.health_ready_085() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_085() TO context_app;
