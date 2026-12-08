-- Index normalized repository path lexemes so task queries can locate records by
-- filenames/directories even when the query does not reproduce their full title.
ALTER TABLE app.record_versions
  ADD COLUMN search_vector_path tsvector NOT NULL DEFAULT ''::tsvector;
CREATE FUNCTION app.update_path_search_vector() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.search_vector_path := to_tsvector(
    'simple',
    lower(regexp_replace(
      regexp_replace(array_to_string(NEW.paths, ' '), '([a-z0-9])([A-Z])', E'\\1 \\2', 'g'),
      '[^A-Za-z0-9]+', ' ', 'g'
    ))
  );
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.update_path_search_vector() FROM PUBLIC;
CREATE TRIGGER record_versions_path_search_vector
  BEFORE INSERT OR UPDATE OF paths ON app.record_versions
  FOR EACH ROW EXECUTE FUNCTION app.update_path_search_vector();
UPDATE app.record_versions SET search_vector_path=to_tsvector(
  'simple',
  lower(regexp_replace(
    regexp_replace(array_to_string(paths, ' '), '([a-z0-9])([A-Z])', E'\\1 \\2', 'g'),
    '[^A-Za-z0-9]+', ' ', 'g'
  ))
);
CREATE OR REPLACE FUNCTION app.health_ready_050() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT app.health_ready_049()
    AND EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='050_path_aware_search'
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='record_versions'
        AND column_name='search_vector_path'
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger
      WHERE tgrelid='app.record_versions'::regclass
        AND tgname='record_versions_path_search_vector' AND NOT tgisinternal
    );
$$;
REVOKE ALL ON FUNCTION app.health_ready_050() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_050() TO context_app;
