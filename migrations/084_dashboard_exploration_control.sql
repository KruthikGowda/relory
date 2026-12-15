-- Dashboard controls are available only to a separately bound operator login.
ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','project.reusable.set',
  'project.agent_contracts.set','session.create','session.revoke','source.register',
  'source.visibility.confirm','source.visibility.invalidate','source.disable',
  'source.credential.set','source.credential.clear','source.gitlab_user.link',
  'source.gitlab_user.unlink','worker.bind','worker.unbind','retention.purge',
  'deletion.replay','deletion.import','project.exploration_hops.set',
  'project.exploration_exception.set','project.exploration_exception.revoke'
));

CREATE INDEX memberships_exploration_subject ON app.memberships(organization_id,subject_id,project_id);

CREATE FUNCTION app.control_exploration(project uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization(); result jsonb;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM app.projects p WHERE p.organization_id=org AND p.id=project) THEN
  RAISE EXCEPTION 'project unavailable' USING ERRCODE='P0002';
 END IF;
 WITH candidates AS (
  SELECT m.subject_id,m.role FROM app.memberships m JOIN app.subjects s
    ON s.organization_id=m.organization_id AND s.id=m.subject_id
  WHERE m.organization_id=org AND m.project_id=project AND NOT s.disabled
  ORDER BY m.subject_id LIMIT 101
 ), members AS (
  SELECT m.*, ARRAY(SELECT t.project_id FROM app.memberships t
   WHERE t.organization_id=org AND t.subject_id=m.subject_id AND t.project_id<>project
   ORDER BY t.project_id LIMIT 101) AS targets
  FROM (SELECT * FROM candidates ORDER BY subject_id LIMIT 100) m
 ), exceptions AS (
  SELECT e.target_id,e.subject_id,e.role,e.max_hops,e.expires_at
  FROM app.project_exploration_exceptions e WHERE e.organization_id=org AND e.project_id=project
  ORDER BY e.expires_at DESC,e.subject_id,e.target_id LIMIT 201
 )
 SELECT jsonb_build_object(
  'project_id',project,
  'limits',(SELECT jsonb_build_object('reader',l.reader_hops,'contributor',l.contributor_hops,'maintainer',l.maintainer_hops)
    FROM app.project_exploration_limits l WHERE l.organization_id=org AND l.project_id=project),
  'members',coalesce((SELECT jsonb_agg(jsonb_build_object('subject_id',m.subject_id,'role',m.role,
    'targets',m.targets[1:100]) ORDER BY m.subject_id) FROM members m),'[]'::jsonb),
  'exceptions',coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.expires_at DESC,e.subject_id,e.target_id)
    FROM (SELECT * FROM exceptions ORDER BY expires_at DESC,subject_id,target_id LIMIT 200) e),'[]'::jsonb),
  'truncated', (SELECT count(*)>100 FROM candidates) OR
    EXISTS(SELECT 1 FROM members WHERE cardinality(targets)>100) OR
    (SELECT count(*)>200 FROM exceptions)
 ) INTO result;
 RETURN result;
END; $$;

CREATE FUNCTION app.control_exploration_limits(project uuid,reader integer,contributor integer,maintainer integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization();
BEGIN
 IF reader IS NULL OR contributor IS NULL OR maintainer IS NULL OR
    reader NOT BETWEEN 0 AND 3 OR contributor NOT BETWEEN 0 AND 3 OR maintainer NOT BETWEEN 0 AND 3 THEN
  RAISE EXCEPTION 'invalid limits' USING ERRCODE='22023';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM app.projects p WHERE p.organization_id=org AND p.id=project) THEN RETURN false; END IF;
 INSERT INTO app.project_exploration_limits(organization_id,project_id,reader_hops,contributor_hops,maintainer_hops)
 VALUES(org,project,reader,contributor,maintainer)
 ON CONFLICT(project_id) DO UPDATE SET reader_hops=excluded.reader_hops,
  contributor_hops=excluded.contributor_hops,maintainer_hops=excluded.maintainer_hops;
 INSERT INTO app.operator_events(organization_id,project_id,target_id,operation,details)
 VALUES(org,project,project,'project.exploration_hops.set',
  jsonb_build_object('reader',reader,'contributor',contributor,'maintainer',maintainer));
 RETURN true;
END; $$;

CREATE FUNCTION app.control_exploration_exception(project uuid,target uuid,subject uuid,expected_role text,minutes integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization(); member_role text; base integer;
BEGIN
 IF project IS NULL OR target IS NULL OR subject IS NULL OR project=target OR
    minutes IS NULL OR minutes NOT BETWEEN 1 AND 30 OR expected_role IS NULL OR
    expected_role NOT IN ('reader','contributor','maintainer') THEN
  RAISE EXCEPTION 'invalid exception' USING ERRCODE='22023';
 END IF;
 -- Lock the authorization inputs until the exception and audit are committed.
 SELECT m.role, CASE m.role WHEN 'reader' THEN l.reader_hops WHEN 'contributor' THEN l.contributor_hops
   WHEN 'maintainer' THEN l.maintainer_hops END INTO member_role,base
 FROM app.memberships m JOIN app.memberships t ON t.organization_id=m.organization_id
    AND t.subject_id=m.subject_id AND t.project_id=target
 JOIN app.subjects s ON s.organization_id=m.organization_id AND s.id=m.subject_id AND NOT s.disabled
 JOIN app.project_exploration_limits l ON l.organization_id=m.organization_id AND l.project_id=m.project_id
 WHERE m.organization_id=org AND m.project_id=project AND m.subject_id=subject
 FOR SHARE OF m,t,s,l;
 IF NOT FOUND OR member_role<>expected_role OR base NOT IN (1,2) THEN RETURN false; END IF;
 INSERT INTO app.project_exploration_exceptions(organization_id,project_id,target_id,subject_id,role,max_hops,expires_at)
 VALUES(org,project,target,subject,member_role,base+1,clock_timestamp()+make_interval(mins=>minutes))
 ON CONFLICT(project_id,target_id,subject_id) DO UPDATE SET role=excluded.role,max_hops=excluded.max_hops,
   expires_at=excluded.expires_at;
 INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
 VALUES(org,project,subject,subject,'project.exploration_exception.set',
   jsonb_build_object('target_project_id',target,'role',member_role,'minutes',minutes));
 RETURN true;
END; $$;

CREATE FUNCTION app.control_revoke_exploration_exception(project uuid,target uuid,subject uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization();
BEGIN
 DELETE FROM app.project_exploration_exceptions e WHERE e.organization_id=org
  AND e.project_id=project AND e.target_id=target AND e.subject_id=subject;
 IF NOT FOUND THEN RETURN false; END IF;
 INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
 VALUES(org,project,subject,subject,'project.exploration_exception.revoke',jsonb_build_object('target_project_id',target));
 RETURN true;
END; $$;

REVOKE ALL ON FUNCTION app.control_exploration(uuid),app.control_exploration_limits(uuid,integer,integer,integer),
 app.control_exploration_exception(uuid,uuid,uuid,text,integer),app.control_revoke_exploration_exception(uuid,uuid,uuid)
 FROM PUBLIC,context_app,context_worker;
GRANT EXECUTE ON FUNCTION app.control_exploration(uuid),app.control_exploration_limits(uuid,integer,integer,integer),
 app.control_exploration_exception(uuid,uuid,uuid,text,integer),app.control_revoke_exploration_exception(uuid,uuid,uuid)
 TO context_control;

CREATE FUNCTION app.health_ready_084() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
 SELECT app.health_ready_083() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='084_dashboard_exploration_control');
$$;
REVOKE ALL ON FUNCTION app.health_ready_084() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_084() TO context_app;
