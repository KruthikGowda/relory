ALTER TABLE app.record_versions
  ADD COLUMN search_vector_code tsvector GENERATED ALWAYS AS (
    to_tsvector(
      'simple',
      lower(
        regexp_replace(
          title || ' ' || content,
          '([a-z0-9])([A-Z])',
          E'\\1 \\2',
          'g'
        )
      )
    )
  ) STORED;

CREATE INDEX record_search_code ON app.record_versions USING gin(search_vector_code);
