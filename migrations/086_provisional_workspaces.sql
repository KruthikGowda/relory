-- Repository hints identify shared pilot workspaces, never provider identities.
-- Ordinary projects keep their explicit membership and enrollment policy.
ALTER TABLE app.projects ADD COLUMN workspace_repository text,
 ADD COLUMN workspace_created_at timestamptz,
 ADD COLUMN workspace_decision text CHECK(workspace_decision IN ('approve','decline')),
 ADD COLUMN workspace_decided_at timestamptz,
 ADD COLUMN workspace_reviewer text,
 ADD CONSTRAINT workspace_review_shape CHECK (
   (workspace_repository IS NULL)=(workspace_created_at IS NULL)
   AND (workspace_decision IS NULL OR workspace_repository IS NOT NULL)
   AND (workspace_decision IS NULL)=(workspace_decided_at IS NULL)
   AND (workspace_decision IS NULL)=(workspace_reviewer IS NULL)
 );
CREATE UNIQUE INDEX workspace_remote_identity ON app.projects(organization_id,workspace_repository)
 WHERE workspace_repository IS NOT NULL;

-- Persist opt-in separately so a membership removal remains effective on retry.
CREATE TABLE app.workspace_participants (
 organization_id uuid NOT NULL,project_id uuid NOT NULL,subject_id uuid NOT NULL,
 joined_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(project_id,subject_id),
 FOREIGN KEY(organization_id,project_id) REFERENCES app.projects(organization_id,id),
 FOREIGN KEY(organization_id,subject_id) REFERENCES app.subjects(organization_id,id)
);
REVOKE ALL ON app.workspace_participants FROM PUBLIC,context_app,context_control,context_worker;

CREATE FUNCTION app.workspace_access(project uuid,person uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT NOT EXISTS(SELECT 1 FROM app.projects p WHERE p.id=project AND p.workspace_repository IS NOT NULL
   AND (p.workspace_decision='decline' OR NOT EXISTS (
    SELECT 1 FROM app.organization_memberships m JOIN app.workspace_participants w
      ON w.organization_id=m.organization_id AND w.subject_id=m.subject_id AND w.project_id=p.id
      WHERE m.subject_id=person
      AND m.organization_id=p.organization_id AND NOT m.disabled)));
$$;
REVOKE ALL ON FUNCTION app.workspace_access(uuid,uuid) FROM PUBLIC;

-- Preserve operator grants, including the existing all-current-and-future scope.
-- A removed grant leaves a marker so a later automatic join cannot reinstate it.
CREATE FUNCTION app.track_workspace_grant() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM app.projects p WHERE p.id=NEW.project_id AND p.workspace_repository IS NOT NULL) THEN
   INSERT INTO app.workspace_participants(organization_id,project_id,subject_id)
   VALUES(NEW.organization_id,NEW.project_id,NEW.subject_id) ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION app.track_workspace_grant() FROM PUBLIC;
CREATE TRIGGER workspace_grant AFTER INSERT ON app.memberships
 FOR EACH ROW EXECUTE FUNCTION app.track_workspace_grant();

CREATE FUNCTION app.request_workspace(credential uuid,remote text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c app.organization_credentials; selected app.projects;
BEGIN
 IF remote IS NULL OR length(remote)>240 OR remote!~'^[a-z0-9.-]+(/[a-z0-9_-][a-z0-9_.-]*){2,}$'
    OR remote LIKE '%..%' OR remote LIKE '%.git' THEN RETURN NULL; END IF;
 SELECT * INTO c FROM app.organization_credentials WHERE id=credential
  AND app.organization_credential_live(credential,'context:read')
  AND app.organization_credential_live(credential,'context:publish')
  AND app.organization_credential_live(credential,'work:write');
 IF NOT FOUND THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(c.organization_id::text,86));
 SELECT * INTO selected FROM app.projects p WHERE p.organization_id=c.organization_id AND p.workspace_repository=remote;
 IF NOT FOUND THEN
   INSERT INTO app.projects(id,organization_id,name,workspace_repository,workspace_created_at)
    VALUES(gen_random_uuid(),c.organization_id,remote,remote,clock_timestamp()) RETURNING * INTO selected;
   INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
    VALUES(c.organization_id,selected.id,c.subject_id,selected.id,'project.create','{"provisional":true}');
 END IF;
 IF selected.workspace_decision='decline' OR NOT app.project_recovery_ready(selected.id) THEN RETURN NULL; END IF;
 INSERT INTO app.workspace_participants(organization_id,project_id,subject_id)
  VALUES(c.organization_id,selected.id,c.subject_id) ON CONFLICT DO NOTHING;
 IF FOUND THEN
   INSERT INTO app.memberships(organization_id,project_id,subject_id,role)
    VALUES(c.organization_id,selected.id,c.subject_id,'contributor');
   INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
    VALUES(c.organization_id,selected.id,c.subject_id,c.subject_id,'membership.set','{"role":"contributor"}');
 END IF;
 IF NOT app.workspace_access(selected.id,c.subject_id)
  OR NOT EXISTS(SELECT 1 FROM app.memberships m WHERE m.project_id=selected.id AND m.subject_id=c.subject_id AND m.role IN ('contributor','maintainer'))
 THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('status','ok','project',jsonb_build_object('id',selected.id,'name',selected.name),
    'writable',true,'review_by',selected.workspace_created_at+interval '720 hours',
    'review_status',CASE WHEN selected.workspace_decision='approve' THEN 'approved'
      WHEN selected.workspace_created_at+interval '720 hours'>statement_timestamp() THEN 'provisional' ELSE 'overdue' END);
END; $$;
REVOKE ALL ON FUNCTION app.request_workspace(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.request_workspace(uuid,text) TO context_app;

CREATE FUNCTION app.control_workspace_reviews() RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',p.id,'name',p.name,'repository',p.workspace_repository,
   'created_at',p.workspace_created_at,'review_by',p.workspace_created_at+interval '720 hours',
   'status',CASE p.workspace_decision WHEN 'approve' THEN 'approved' WHEN 'decline' THEN 'declined'
     ELSE CASE WHEN p.workspace_created_at+interval '720 hours'>statement_timestamp() THEN 'provisional' ELSE 'overdue' END END)
 FROM app.projects p WHERE p.organization_id=app.control_organization() AND p.workspace_repository IS NOT NULL
 ORDER BY p.workspace_decision IS NULL DESC,p.workspace_created_at,p.id;
$$;
CREATE FUNCTION app.control_review_workspace(project uuid,decision text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization();
BEGIN
 IF decision IS NULL OR decision NOT IN ('approve','decline') THEN RETURN false; END IF;
 UPDATE app.projects SET workspace_decision=decision,workspace_decided_at=clock_timestamp(),
  workspace_reviewer=session_user,auth_epoch=auth_epoch+1
 WHERE organization_id=org AND id=project AND workspace_repository IS NOT NULL AND workspace_decision IS NULL;
 IF FOUND THEN RETURN true; END IF;
 RETURN EXISTS(SELECT 1 FROM app.projects p WHERE p.id=project AND p.organization_id=org AND p.workspace_decision=decision);
END; $$;
REVOKE ALL ON FUNCTION app.control_workspace_reviews(),app.control_review_workspace(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.control_workspace_reviews(),app.control_review_workspace(uuid,text) TO context_control;

CREATE FUNCTION app.health_ready_086() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
 SELECT app.health_ready_085() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='086_provisional_workspaces');
$$;
REVOKE ALL ON FUNCTION app.health_ready_086() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_086() TO context_app;

CREATE OR REPLACE FUNCTION app.organization_projects(requested_credential uuid,after_id uuid DEFAULT NULL,result_limit integer DEFAULT 20,exact_name text DEFAULT NULL)
RETURNS TABLE(id uuid,name text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT p.id,p.name FROM app.organization_credentials c
 JOIN app.memberships m ON m.organization_id=c.organization_id AND m.subject_id=c.subject_id
 JOIN app.projects p ON p.organization_id=m.organization_id AND p.id=m.project_id
 WHERE c.id=requested_credential AND app.organization_credential_live(c.id,'context:read')
 AND app.workspace_access(p.id,c.subject_id) AND app.project_recovery_ready(p.id) AND (after_id IS NULL OR p.id>after_id)
 AND (exact_name IS NULL OR lower(p.name)=lower(exact_name))
 ORDER BY p.id LIMIT least(greatest(result_limit,1),51);
$$;

CREATE OR REPLACE FUNCTION app.bind_organization_project(requested_credential uuid,requested_project uuid,requested_host text DEFAULT NULL)
RETURNS TABLE(organization_id uuid,project_id uuid,subject_id uuid,session_id uuid,scopes text[],source_publisher boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_column
DECLARE c app.organization_credentials;existing app.sessions;bound_project uuid;
BEGIN
 SELECT x.* INTO c FROM app.organization_credentials x
 WHERE x.id=requested_credential AND app.organization_credential_live(x.id,'context:read');
 IF NOT FOUND OR NOT app.workspace_access(requested_project,c.subject_id) OR NOT app.project_recovery_ready(requested_project) OR NOT EXISTS(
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

CREATE OR REPLACE FUNCTION app.live_session(required_scope text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM app.sessions s JOIN app.subjects u ON u.id=s.subject_id
 JOIN app.memberships m ON m.project_id=s.project_id AND m.subject_id=s.subject_id
 WHERE s.id=nullif(current_setting('app.session_id',true),'')::uuid
 AND s.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
 AND s.project_id=app.active_project() AND s.organization_id=app.active_org()
 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND NOT u.disabled
 AND app.workspace_access(s.project_id,s.subject_id)
 AND app.project_recovery_ready(s.project_id) AND required_scope=ANY(s.scopes)
 AND (s.organization_credential_id IS NULL OR app.organization_credential_live(s.organization_credential_id,required_scope))
 AND (s.oidc_identity_hash IS NULL OR EXISTS(SELECT 1 FROM app.external_identities e
 WHERE e.organization_id=s.organization_id AND e.subject_id=s.subject_id
 AND e.issuer=s.oidc_issuer AND e.identity_hash=s.oidc_identity_hash))
 AND (required_scope<>'context:review' OR m.role='maintainer')
 AND (required_scope NOT IN ('context:publish','work:write') OR m.role IN ('contributor','maintainer')));
$$;

CREATE OR REPLACE FUNCTION app.authorized_exploration_project(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH RECURSIVE actor AS (
   SELECT m.organization_id,m.project_id,m.subject_id,m.role,
     CASE m.role WHEN 'reader' THEN l.reader_hops
       WHEN 'contributor' THEN l.contributor_hops
       WHEN 'maintainer' THEN l.maintainer_hops END AS base_hops
   FROM app.memberships m
   LEFT JOIN app.project_exploration_limits l ON l.project_id=m.project_id AND l.organization_id=m.organization_id
   WHERE m.organization_id=app.active_org()
     AND m.project_id=app.active_project()
     AND m.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
 ), limits AS (
   SELECT a.*,
     CASE WHEN a.base_hops>0 AND e.max_hops IS NOT NULL THEN greatest(a.base_hops,least(a.base_hops+1,e.max_hops))
       ELSE a.base_hops END AS max_hops
   FROM actor a LEFT JOIN app.project_exploration_exceptions e
     ON e.organization_id=a.organization_id AND e.project_id=a.project_id AND e.target_id=target
     AND e.subject_id=a.subject_id AND e.role=a.role AND e.expires_at>statement_timestamp()
 ), path(project_id,hops) AS (
   SELECT l.project_id,0 FROM limits l WHERE l.max_hops IS NOT NULL
   UNION
   SELECT d.provider_project_id,p.hops+1
   FROM path p CROSS JOIN limits l
   JOIN app.dependencies d ON d.organization_id=l.organization_id
   JOIN app.memberships member ON member.organization_id=l.organization_id
      AND member.project_id=d.provider_project_id AND member.subject_id=l.subject_id
   WHERE app.workspace_access(member.project_id,member.subject_id) AND d.consumer_project_id=p.project_id AND p.hops<l.max_hops
 )
 SELECT current_setting('app.discovery_mode',true)='authorized_projects'
   AND app.live_session('context:read') AND app.live_session('context:explore')
   AND NOT app.source_publisher_session()
   AND EXISTS(
     SELECT 1 FROM limits l
     JOIN app.memberships m ON m.organization_id=l.organization_id AND m.subject_id=l.subject_id
       AND m.project_id=target
     WHERE app.workspace_access(m.project_id,m.subject_id) AND app.project_recovery_ready(m.project_id)
       AND (l.max_hops IS NULL OR EXISTS(SELECT 1 FROM path WHERE project_id=target))
   );
$$;


-- One projection for the operator catalog and on-demand detail. Contents stay
-- out of the snapshot. A control login alone has no source audience attestation.
CREATE FUNCTION app.operator_memory_eligible(r app.records,v app.record_versions) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.state IN ('proposed','accepted') AND NOT r.restricted
   AND r.expires_at>statement_timestamp() AND v.version=r.current_version
   AND v.valid_from<=statement_timestamp() AND (v.valid_until IS NULL OR v.valid_until>statement_timestamp())
   AND app.project_recovery_ready(r.project_id)
   AND EXISTS(SELECT 1 FROM app.projects p WHERE p.id=r.project_id AND p.organization_id=r.organization_id
     AND p.workspace_decision IS DISTINCT FROM 'decline')
   AND NOT EXISTS(SELECT 1 FROM app.source_record_lineage l WHERE l.record_id=r.id);
$$;
REVOKE ALL ON FUNCTION app.operator_memory_eligible(app.records,app.record_versions) FROM PUBLIC;

CREATE FUNCTION app.control_read_memory(project uuid,requested uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',r.id,'project_id',r.project_id,'title',v.title,
   'content',v.content,'version',v.version)
 FROM app.records r JOIN app.record_versions v ON v.organization_id=r.organization_id
   AND v.project_id=r.project_id AND v.record_id=r.id AND v.version=r.current_version
 WHERE r.organization_id=app.control_organization() AND r.project_id=project AND r.id=requested
   AND app.operator_memory_eligible(r,v);
$$;
REVOKE ALL ON FUNCTION app.control_read_memory(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.control_read_memory(uuid,uuid) TO context_control;
