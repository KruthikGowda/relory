-- Native host state contains identifiers and completion receipts, never prompts/transcripts.
ALTER TABLE app.work_leases ADD UNIQUE(organization_id,project_id,session_id,id);
CREATE TABLE app.lifecycle_tasks (
 organization_id uuid NOT NULL, project_id uuid NOT NULL, session_id uuid NOT NULL REFERENCES app.sessions(id) ON DELETE CASCADE,
 client_key text NOT NULL CHECK(length(client_key)=64), id uuid NOT NULL UNIQUE,
 prompt_key text NOT NULL CHECK(length(prompt_key)=64), lease_id uuid,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), completed_at timestamptz,
 completion_hash text, completion_result jsonb,
 PRIMARY KEY(project_id,session_id,client_key),
 FOREIGN KEY(organization_id,project_id) REFERENCES app.projects(organization_id,id),
 FOREIGN KEY(organization_id,project_id,session_id,lease_id) REFERENCES app.work_leases(organization_id,project_id,session_id,id) ON DELETE CASCADE
);
CREATE INDEX lifecycle_tasks_retention ON app.lifecycle_tasks(project_id,created_at);
ALTER TABLE app.lifecycle_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.lifecycle_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY lifecycle_own ON app.lifecycle_tasks FOR ALL USING (
 organization_id=app.active_org() AND project_id=app.active_project()
 AND session_id=nullif(current_setting('app.session_id',true),'')::uuid
 AND app.live_session('context:read') AND NOT app.source_publisher_session()
) WITH CHECK (
 organization_id=app.active_org() AND project_id=app.active_project()
 AND session_id=nullif(current_setting('app.session_id',true),'')::uuid
 AND app.live_session('context:read') AND NOT app.source_publisher_session()
);
GRANT SELECT,INSERT,UPDATE,DELETE ON app.lifecycle_tasks TO context_app;
CREATE FUNCTION app.purge_lifecycle_tasks(requested_project uuid,batch_size integer DEFAULT 100)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE removed integer;
BEGIN
 IF requested_project IS DISTINCT FROM app.worker_active_project() OR batch_size IS NULL OR batch_size<1 OR batch_size>500
 THEN RAISE EXCEPTION 'invalid retention bounds' USING ERRCODE='22023'; END IF;
 DELETE FROM app.lifecycle_tasks t USING (
  SELECT id FROM app.lifecycle_tasks WHERE project_id=requested_project
   AND created_at<clock_timestamp()-interval '7 days' ORDER BY created_at,id LIMIT batch_size FOR UPDATE SKIP LOCKED
 ) expired WHERE t.id=expired.id;
 GET DIAGNOSTICS removed=ROW_COUNT; RETURN removed;
END;
$$;
REVOKE ALL ON FUNCTION app.purge_lifecycle_tasks(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_lifecycle_tasks(uuid,integer) TO context_worker;
CREATE FUNCTION app.health_ready_058() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_057() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='058_native_lifecycle')
 AND to_regclass('app.lifecycle_tasks') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.health_ready_058() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_058() TO context_app;
