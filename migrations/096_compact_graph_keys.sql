-- Store the same 128-bit equality marker in 16 bytes in the heap and both indexes.
-- Keep the original hexadecimal lookup contract and all existing function grants.
ALTER TABLE app.knowledge_index_edges DROP CONSTRAINT knowledge_index_edges_entity_hash_check;
ALTER TABLE app.knowledge_index_edges ALTER COLUMN entity_hash TYPE uuid USING entity_hash::uuid;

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
    entity_kind,entity_hash::uuid
  FROM bounded
  WHERE ordinal<=64
  ON CONFLICT DO NOTHING;
END;
$$;

CREATE OR REPLACE FUNCTION app.lookup_knowledge_index(
  authorized_record_ids uuid[],requested_entity_kinds text[],
  requested_entity_hashes text[],max_rows integer DEFAULT 200
) RETURNS TABLE(record_id uuid,version integer,entity_kind text,entity_hash text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,app SET row_security=on AS $$
  SELECT i.record_id,i.version,i.entity_kind,replace(i.entity_hash::text,'-','')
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
    AND (requested_entity_hashes IS NULL OR replace(i.entity_hash::text,'-','')=ANY(requested_entity_hashes))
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

CREATE FUNCTION app.health_ready_096() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_095()
   AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='096_compact_graph_keys');
$$;
REVOKE ALL ON FUNCTION app.health_ready_096() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_096() TO context_app;
