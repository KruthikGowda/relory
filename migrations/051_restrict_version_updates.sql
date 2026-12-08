-- Runtime auto-accept paths only change a version's state. Keep all other
-- version fields, including trigger-derived search vectors, read-only.
REVOKE UPDATE ON app.record_versions FROM context_app;
GRANT UPDATE(state) ON app.record_versions TO context_app;

CREATE OR REPLACE FUNCTION app.health_ready_051() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.health_ready_050()
    AND EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='051_restrict_version_updates'
    )
    AND NOT has_table_privilege('context_app','app.record_versions','UPDATE')
    AND has_column_privilege('context_app','app.record_versions','state','UPDATE')
    AND NOT has_column_privilege('context_app','app.record_versions','search_vector_path','UPDATE');
$$;
REVOKE ALL ON FUNCTION app.health_ready_051() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_051() TO context_app;
