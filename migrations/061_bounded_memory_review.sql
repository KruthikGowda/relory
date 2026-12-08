-- Content-free, credential-bound state for a single corrective completion review.
ALTER TABLE app.lifecycle_tasks ADD COLUMN review_requested_at timestamptz;
CREATE FUNCTION app.health_ready_061() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_058()
 AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='061_bounded_memory_review')
 AND EXISTS(SELECT 1 FROM pg_catalog.pg_attribute
   WHERE attrelid='app.lifecycle_tasks'::regclass AND attname='review_requested_at' AND NOT attisdropped);
$$;
REVOKE ALL ON FUNCTION app.health_ready_061() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_061() TO context_app;
