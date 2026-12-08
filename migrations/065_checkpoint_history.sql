-- Content-free history makes confirmed retries addressable after a newer prompt.
-- No proposal text, prompt, reply, bearer or new source capability is stored here.
CREATE TABLE app.lifecycle_task_history (
 id uuid PRIMARY KEY,
 organization_id uuid NOT NULL,
 project_id uuid NOT NULL,
 session_id uuid NOT NULL REFERENCES app.sessions(id) ON DELETE CASCADE,
 client_key text NOT NULL CHECK(length(client_key)=64),
 lease_id uuid,
 created_at timestamptz NOT NULL,
 completed_at timestamptz,
 review_requested_at timestamptz,
 completion_hash text,
 completion_result jsonb,
 FOREIGN KEY(organization_id,project_id) REFERENCES app.projects(organization_id,id)
);
CREATE INDEX lifecycle_history_retention ON app.lifecycle_task_history(session_id,created_at);
ALTER TABLE app.lifecycle_task_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.lifecycle_task_history FORCE ROW LEVEL SECURITY;
CREATE POLICY lifecycle_history_own ON app.lifecycle_task_history FOR ALL USING (
 organization_id=app.active_org() AND project_id=app.active_project()
 AND session_id=nullif(current_setting('app.session_id',true),'')::uuid
 AND app.live_session('context:read') AND NOT app.source_publisher_session()
) WITH CHECK (
 organization_id=app.active_org() AND project_id=app.active_project()
 AND session_id=nullif(current_setting('app.session_id',true),'')::uuid
 AND app.live_session('context:read') AND NOT app.source_publisher_session()
);
REVOKE ALL ON app.lifecycle_task_history FROM PUBLIC,context_worker;
GRANT SELECT,INSERT,UPDATE,DELETE ON app.lifecycle_task_history TO context_app;
CREATE OR REPLACE FUNCTION app.organization_bound_project(requested_credential uuid,requested_host text DEFAULT NULL,requested_task uuid DEFAULT NULL)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT candidate.project_id FROM (
 SELECT b.project_id FROM app.organization_host_bindings b
 WHERE b.credential_id=requested_credential AND b.host_key=requested_host
 UNION SELECT t.project_id FROM app.lifecycle_tasks t JOIN app.sessions s ON s.id=t.session_id
 WHERE s.organization_credential_id=requested_credential AND t.id=requested_task
 UNION SELECT t.project_id FROM app.lifecycle_task_history t JOIN app.sessions s ON s.id=t.session_id
 WHERE s.organization_credential_id=requested_credential AND t.id=requested_task
 ) candidate WHERE app.organization_credential_live(requested_credential,'context:read') LIMIT 1;
$$;
REVOKE ALL ON FUNCTION app.organization_bound_project(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.organization_bound_project(uuid,text,uuid) TO context_app;
CREATE FUNCTION app.health_ready_065() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_064() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='065_checkpoint_history')
 AND to_regclass('app.lifecycle_task_history') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.health_ready_065() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_065() TO context_app;

-- Existing project-bound worker retention now includes the content-free history.
CREATE OR REPLACE FUNCTION app.purge_lifecycle_tasks(requested_project uuid,batch_size integer DEFAULT 100)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE removed integer; archived integer;
BEGIN
 IF requested_project IS DISTINCT FROM app.worker_active_project() OR batch_size IS NULL OR batch_size<1 OR batch_size>500
 THEN RAISE EXCEPTION 'invalid retention bounds' USING ERRCODE='22023'; END IF;
 DELETE FROM app.lifecycle_tasks t USING (
  SELECT id FROM app.lifecycle_tasks WHERE project_id=requested_project
   AND created_at<clock_timestamp()-interval '7 days' ORDER BY created_at,id LIMIT batch_size FOR UPDATE SKIP LOCKED
 ) expired WHERE t.id=expired.id;
 GET DIAGNOSTICS removed=ROW_COUNT;
 DELETE FROM app.lifecycle_task_history t USING (
  SELECT id FROM app.lifecycle_task_history WHERE project_id=requested_project
   AND created_at<clock_timestamp()-interval '7 days' ORDER BY created_at,id LIMIT batch_size FOR UPDATE SKIP LOCKED
 ) expired WHERE t.id=expired.id;
 GET DIAGNOSTICS archived=ROW_COUNT;
 RETURN removed+archived;
END; $$;
REVOKE ALL ON FUNCTION app.purge_lifecycle_tasks(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_lifecycle_tasks(uuid,integer) TO context_worker;
