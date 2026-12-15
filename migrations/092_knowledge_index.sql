-- Derived, hash-only anchors for bounded graph lookup. This index never stores
-- record text and never changes record visibility or source provenance.
CREATE TABLE app.knowledge_index_edges (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  record_id uuid NOT NULL,
  version integer NOT NULL,
  entity_kind text NOT NULL CHECK (entity_kind IN (
    'path','ticket','component','symbol','method_api','pr','concept'
  )),
  entity_hash text NOT NULL CHECK (entity_hash ~ '^[0-9a-f]{32}$'),
  PRIMARY KEY (record_id,version,entity_kind,entity_hash),
  FOREIGN KEY (record_id,version) REFERENCES app.record_versions(record_id,version)
    ON DELETE CASCADE
);
CREATE INDEX knowledge_index_lookup
  ON app.knowledge_index_edges(
    organization_id,project_id,entity_kind,entity_hash,record_id,version
  );
ALTER TABLE app.knowledge_index_edges ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.knowledge_index_edges FORCE ROW LEVEL SECURITY;
CREATE POLICY knowledge_index_session_read ON app.knowledge_index_edges FOR SELECT USING (
  organization_id=app.active_org() AND app.live_session('context:read')
);

-- Populate only safe, bounded markers and store their hashes. The body is used
-- transiently by this transaction and is never inserted into the index.
CREATE OR REPLACE FUNCTION app.populate_knowledge_index_for_version(
  target_organization uuid,target_project uuid,target_record uuid,target_version integer,
  target_title text,target_content text,target_paths text[]
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,app AS $$
BEGIN
  DELETE FROM app.knowledge_index_edges
  WHERE record_id=target_record AND version=target_version;
  INSERT INTO app.knowledge_index_edges(
    organization_id,project_id,record_id,version,entity_kind,entity_hash
  )
  WITH source_text AS (
    SELECT left(coalesce(target_title,'') || E'\n' || coalesce(target_content,''),12000) AS text
  ), anchors(entity_kind,marker) AS (
    SELECT 'path', lower(path) FROM unnest(coalesce(target_paths,'{}'::text[])) path
    UNION ALL
    -- Historical captures often included a relative path in the text only.
    -- Require a directory and a known extension, never a full URL or home path.
    SELECT 'path', lower(match[2]) FROM source_text
      CROSS JOIN LATERAL regexp_matches(source_text.text,
        '(^|[[:space:](`])((?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/){1,16}[A-Za-z0-9_.-]+[.](?:tsx?|jsx?|md|json|css|scss|py|go|java|vue|sql))\M','gi') match
      WHERE match[2] !~ '(^|/)[.][.](/|$)'
    UNION ALL
    SELECT 'ticket', lower(match[1]) FROM source_text
      CROSS JOIN LATERAL regexp_matches(source_text.text,
        '([A-Za-z][A-Za-z0-9]{1,15}-[0-9]{1,8})','gi') match
    UNION ALL
    SELECT 'component', lower(match[1]) FROM source_text
      CROSS JOIN LATERAL regexp_matches(source_text.text,
        '([A-Z][A-Za-z0-9]{2,96}(Component|Widget|View|Props|Controller|Provider|Hook))','g') match
    UNION ALL
    SELECT 'method_api', lower(match[1]) FROM source_text
      CROSS JOIN LATERAL regexp_matches(source_text.text,
        '((GET|POST|PUT|PATCH|DELETE)[[:space:]]+/[A-Za-z0-9_./{}:-]{1,180})','gi') match
    UNION ALL
    SELECT 'pr', CASE WHEN lower(match[1]) LIKE 'pr%' THEN 'pr' ELSE 'mr' END || regexp_replace(match[1],'[^0-9]','','g') FROM source_text
      CROSS JOIN LATERAL regexp_matches(source_text.text,
        '((PR|MR)[[:space:]#:-]*[0-9]{1,8}|![0-9]{1,8})','gi') match
    UNION ALL
    SELECT 'symbol', lower(match[1]) FROM source_text
      CROSS JOIN LATERAL regexp_matches(source_text.text,
        '([A-Za-z_$][A-Za-z0-9_$-]{3,127})','g') match
      WHERE match[1] ~ '([a-z][A-Z])|[a-zA-Z]_[a-zA-Z]'
    UNION ALL
    SELECT 'concept', word FROM regexp_split_to_table(
      lower(coalesce(target_title,'')), '[^a-z0-9]+'
    ) word
    WHERE length(word) BETWEEN 7 AND 64
      AND word NOT IN (
        'context','project','record','contract','decision','current','version',
        'accepted','proposed','updated','created','source','memory'
      )
  ), safe AS (
    SELECT DISTINCT entity_kind,md5(marker) AS entity_hash
    FROM anchors
    WHERE marker IS NOT NULL
      AND length(marker) BETWEEN 3 AND 256
      AND marker !~ '[[:cntrl:]]'
  ), bounded AS (
    SELECT entity_kind,entity_hash,
      row_number() OVER (
        ORDER BY CASE entity_kind
          WHEN 'path' THEN 1 WHEN 'ticket' THEN 2 WHEN 'component' THEN 3
          WHEN 'method_api' THEN 4 WHEN 'pr' THEN 5 WHEN 'symbol' THEN 6 ELSE 7
        END,entity_hash
      ) AS ordinal
    FROM safe
  )
  SELECT target_organization,target_project,target_record,target_version,
    entity_kind,entity_hash
  FROM bounded
  WHERE ordinal<=64
  ON CONFLICT DO NOTHING;
END;
$$;

CREATE OR REPLACE FUNCTION app.rebuild_knowledge_index_for_version()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,app AS $$
BEGIN
  PERFORM app.populate_knowledge_index_for_version(
    NEW.organization_id,NEW.project_id,NEW.record_id,NEW.version,
    NEW.title,NEW.content,NEW.paths
  );
  RETURN NEW;
END;
$$;
CREATE TRIGGER record_versions_knowledge_index
AFTER INSERT OR UPDATE OF title,content,paths ON app.record_versions
FOR EACH ROW EXECUTE FUNCTION app.rebuild_knowledge_index_for_version();

-- Existing versions receive the same deterministic derivation as future writes.
SELECT app.populate_knowledge_index_for_version(
  v.organization_id,v.project_id,v.record_id,v.version,v.title,v.content,v.paths
)
FROM app.record_versions v;

-- Lookup is intentionally seed-bound. It can return only current, RLS-readable
-- records among the caller-supplied IDs; hashes do not create a new access path.
CREATE OR REPLACE FUNCTION app.lookup_knowledge_index(
  authorized_record_ids uuid[],requested_entity_kinds text[],
  requested_entity_hashes text[],max_rows integer DEFAULT 200
) RETURNS TABLE(record_id uuid,version integer,entity_kind text,entity_hash text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,app SET row_security=on AS $$
  SELECT i.record_id,i.version,i.entity_kind,i.entity_hash
  FROM app.knowledge_index_edges i
  JOIN app.records r ON r.id=i.record_id
    AND r.organization_id=i.organization_id AND r.project_id=i.project_id
  JOIN app.record_versions v ON v.record_id=i.record_id
    AND v.version=i.version AND v.organization_id=i.organization_id
    AND v.project_id=i.project_id
  WHERE cardinality(coalesce(authorized_record_ids,'{}'::uuid[])) BETWEEN 1 AND 512
    AND i.organization_id=app.active_org()
    AND i.project_id=ANY(app.search_project_ids())
    AND i.record_id=ANY(authorized_record_ids)
    AND (requested_entity_kinds IS NULL OR i.entity_kind=ANY(requested_entity_kinds))
    AND (requested_entity_hashes IS NULL OR i.entity_hash=ANY(requested_entity_hashes))
    AND r.current_version=v.version
    AND r.state NOT IN ('revoked','superseded')
    AND r.expires_at>clock_timestamp()
    AND v.valid_from<=clock_timestamp()
    AND (v.valid_until IS NULL OR v.valid_until>clock_timestamp())
    AND app.can_read_project(
      r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted,r.id
    )
    AND app.source_record_visible(r.id)
  ORDER BY i.record_id,i.version,i.entity_kind,i.entity_hash
  LIMIT least(greatest(coalesce(max_rows,1),1),500);
$$;

REVOKE ALL ON app.knowledge_index_edges FROM PUBLIC;
REVOKE ALL ON FUNCTION app.populate_knowledge_index_for_version(uuid,uuid,uuid,integer,text,text,text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.rebuild_knowledge_index_for_version() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.lookup_knowledge_index(uuid[],text[],text[],integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lookup_knowledge_index(uuid[],text[],text[],integer) TO context_app;

CREATE FUNCTION app.health_ready_092() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_091()
   AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='092_knowledge_index')
   AND to_regclass('app.knowledge_index_edges') IS NOT NULL
   AND to_regprocedure('app.lookup_knowledge_index(uuid[],text[],text[],integer)') IS NOT NULL
   AND EXISTS(
     SELECT 1 FROM pg_catalog.pg_trigger
     WHERE tgrelid='app.record_versions'::regclass
       AND tgname='record_versions_knowledge_index' AND NOT tgisinternal
   );
$$;
REVOKE ALL ON FUNCTION app.health_ready_092() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_092() TO context_app;
