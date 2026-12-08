-- Content-free private checkpoint binding. Existing forced RLS remains authoritative.
ALTER TABLE app.lifecycle_tasks
 ADD COLUMN checkpoint_mode smallint NOT NULL DEFAULT 0 CHECK(checkpoint_mode BETWEEN 0 AND 4),
 ADD COLUMN checkpoint_plan_hash text CHECK(checkpoint_plan_hash ~ '^[0-9a-f]{64}$'),
 ADD COLUMN checkpoint_plan_count smallint CHECK(checkpoint_plan_count BETWEEN 0 AND 16);
ALTER TABLE app.lifecycle_task_history
 ADD COLUMN checkpoint_mode smallint NOT NULL DEFAULT 0 CHECK(checkpoint_mode BETWEEN 0 AND 4),
 ADD COLUMN checkpoint_plan_hash text CHECK(checkpoint_plan_hash ~ '^[0-9a-f]{64}$'),
 ADD COLUMN checkpoint_plan_count smallint CHECK(checkpoint_plan_count BETWEEN 0 AND 16);
CREATE FUNCTION app.health_ready_066() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_065() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='066_private_checkpoint');
$$;
REVOKE ALL ON FUNCTION app.health_ready_066() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_066() TO context_app;
