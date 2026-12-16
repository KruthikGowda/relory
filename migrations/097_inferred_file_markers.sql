-- Rebuild derived markers in the same transaction as the trigger change.
-- Serialize with captures so no write can retain the previous derivation.
LOCK TABLE app.record_versions IN SHARE ROW EXCLUSIVE MODE;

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
  ), mentions AS (
    -- Keep visible Markdown labels separate from file destinations.
    SELECT regexp_replace(text,'\[([^][[:space:]]+)\]\(([^()[:space:]]+)\)','\1 \2','g') AS text
    FROM source_text
  ), prose AS (
    -- Directory, component and file names inside a path are not separate symbols.
    SELECT regexp_replace(text,'[^[:space:]]*/[^[:space:]]*',' ','g') AS text FROM mentions
  ), filenames AS (
    SELECT regexp_replace(
      regexp_replace(rtrim(ltrim(token,$trim$`"'([<$trim$),$trim$`"')]>,;.:$trim$), ':[0-9]{1,8}(:[0-9]{1,8})?$',''),
      '^[.]/','') AS path
    FROM mentions CROSS JOIN LATERAL regexp_split_to_table(mentions.text,'[[:space:]]+') token
    WHERE position('/' IN token)>0 AND length(token)<=300
  ), anchors(entity_kind,marker) AS (
    SELECT 'path', lower(path) FROM unnest(coalesce(target_paths,'{}'::text[])) path
    UNION ALL
    -- File mentions are inferred lookup keys only. Never mutate the original paths.
    SELECT 'path',lower(path) FROM filenames
    WHERE length(path)<=256
      AND path ~* '^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/){1,16}[A-Za-z0-9_-][A-Za-z0-9_.-]*[.](?:tsx?|jsx?|md|json|css|scss|py|go|java|vue|sql)$'
      AND path !~* '(^|/)(secrets?|credentials?|node_modules|vendor|dist)([./]|$)'
    UNION ALL
    SELECT 'ticket', lower(match[1]) FROM prose
      CROSS JOIN LATERAL regexp_matches(prose.text,
        '([A-Za-z][A-Za-z0-9]{1,15}-[0-9]{1,8})','gi') match
    UNION ALL
    SELECT 'component', lower(match[1]) FROM prose
      CROSS JOIN LATERAL regexp_matches(prose.text,
        '([A-Z][A-Za-z0-9]{2,96}(Component|Widget|View|Props|Controller|Provider|Hook))','g') match
    UNION ALL
    SELECT 'method_api', lower(match[1]) FROM source_text
      CROSS JOIN LATERAL regexp_matches(source_text.text,
        '((GET|POST|PUT|PATCH|DELETE)[[:space:]]+/[A-Za-z0-9_./{}:-]{1,180})','gi') match
    UNION ALL
    SELECT 'pr', CASE WHEN lower(match[1]) LIKE 'pr%' THEN 'pr' ELSE 'mr' END || regexp_replace(match[1],'[^0-9]','','g') FROM prose
      CROSS JOIN LATERAL regexp_matches(prose.text,
        '((PR|MR)[[:space:]#:-]*[0-9]{1,8}|![0-9]{1,8})','gi') match
    UNION ALL
    SELECT 'symbol', lower(match[1]) FROM prose
      CROSS JOIN LATERAL regexp_matches(prose.text,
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

SELECT app.populate_knowledge_index_for_version(
  v.organization_id,v.project_id,v.record_id,v.version,v.title,v.content,v.paths
)
FROM app.record_versions v JOIN app.records r ON r.id=v.record_id AND r.current_version=v.version;

CREATE FUNCTION app.health_ready_097() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_096()
   AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='097_inferred_file_markers');
$$;
REVOKE ALL ON FUNCTION app.health_ready_097() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_097() TO context_app;
