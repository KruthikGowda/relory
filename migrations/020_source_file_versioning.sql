ALTER TABLE app.source_record_lineage
  ADD COLUMN source_path text,
  ADD CONSTRAINT source_record_lineage_path_length
    CHECK (source_path IS NULL OR length(source_path) BETWEEN 1 AND 256);

UPDATE app.source_record_lineage l SET source_path=(regexp_match(v.content,E'File: ([^\\r\\n]+)'))[1]
FROM app.records r JOIN app.record_versions v
  ON v.record_id=r.id AND v.version=r.current_version
WHERE l.record_id=r.id AND v.content LIKE 'GitLab source candidate.%';

WITH ranked AS (
  SELECT l.source_id,l.record_id,l.source_path,
    row_number() OVER (PARTITION BY l.source_id,l.source_path ORDER BY v.created_at DESC,r.id DESC) AS rank
  FROM app.source_record_lineage l
  JOIN app.records r ON r.id=l.record_id
  JOIN app.record_versions v ON v.record_id=r.id AND v.version=r.current_version
  WHERE l.source_path IS NOT NULL
), duplicates AS (
  SELECT record_id FROM ranked WHERE rank>1
)
UPDATE app.records r SET state='superseded',audience='project'
WHERE r.id IN (SELECT record_id FROM duplicates);

WITH ranked AS (
  SELECT l.source_id,l.record_id,l.source_path,
    row_number() OVER (PARTITION BY l.source_id,l.source_path ORDER BY v.created_at DESC,r.id DESC) AS rank
  FROM app.source_record_lineage l
  JOIN app.records r ON r.id=l.record_id
  JOIN app.record_versions v ON v.record_id=r.id AND v.version=r.current_version
  WHERE l.source_path IS NOT NULL
)
UPDATE app.source_record_lineage l SET source_path=NULL
FROM ranked d WHERE d.rank>1 AND d.source_id=l.source_id AND d.record_id=l.record_id;

CREATE UNIQUE INDEX source_record_lineage_active_path
  ON app.source_record_lineage(source_id,source_path) WHERE source_path IS NOT NULL;

-- Existing consumers may have cached duplicate records; make their opaque cursors reset once.
UPDATE app.projects p SET auth_epoch=auth_epoch+1
WHERE p.id IN (SELECT l.project_id FROM app.source_record_lineage l WHERE l.source_path IS NOT NULL);

CREATE OR REPLACE FUNCTION app.source_candidate_source(requested_source uuid)
RETURNS TABLE (project_id uuid,source_ref text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  RETURN QUERY SELECT s.project_id,s.source_ref FROM app.source_registry s
    WHERE s.id=requested_source AND s.source_type='gitlab_project' AND s.state='registered'
      AND s.all_project_members_authorized
      AND s.organization_id=app.active_org() AND s.project_id=app.active_project()
      AND app.source_publisher_session()
    FOR UPDATE OF s;
END;
$$;

CREATE FUNCTION app.source_record_for_path(requested_source uuid,requested_path text)
RETURNS TABLE (record_id uuid,current_version integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT app.source_publisher_session() THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN QUERY
    SELECT r.id,r.current_version FROM app.source_registry s
    JOIN app.source_record_lineage l ON l.source_id=s.id AND l.organization_id=s.organization_id
      AND l.project_id=s.project_id AND l.source_path=requested_path
    JOIN app.records r ON r.id=l.record_id AND r.organization_id=l.organization_id
      AND r.project_id=l.project_id
    WHERE s.id=requested_source AND s.source_type='gitlab_project' AND s.state='registered'
      AND s.all_project_members_authorized AND s.organization_id=app.active_org()
      AND s.project_id=app.active_project()
    FOR UPDATE OF r;
END;
$$;
REVOKE ALL ON FUNCTION app.source_record_for_path(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_record_for_path(uuid,text) TO context_app;

DROP FUNCTION app.link_source_record(uuid,uuid);
CREATE FUNCTION app.link_source_record(
  requested_source uuid,requested_record uuid,requested_path text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE inserted_rows integer;
BEGIN
  IF NOT app.source_publisher_session() THEN RAISE EXCEPTION 'forbidden'; END IF;
  INSERT INTO app.source_record_lineage(organization_id,project_id,source_id,record_id,source_path)
  SELECT app.active_org(),app.active_project(),s.id,r.id,requested_path
  FROM app.source_registry s JOIN app.records r ON r.id=requested_record
    AND r.organization_id=s.organization_id AND r.project_id=s.project_id
    AND r.state IN ('proposed','accepted') AND r.audience IN ('project','consumers')
  WHERE s.id=requested_source AND s.organization_id=app.active_org()
    AND s.project_id=app.active_project() AND s.source_type='gitlab_project'
    AND s.state='registered' AND s.all_project_members_authorized
    AND EXISTS (SELECT 1 FROM app.receipts receipt
      WHERE receipt.organization_id=app.active_org() AND receipt.project_id=app.active_project()
        AND receipt.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
        AND receipt.operation='propose_source' AND receipt.result->>'id'=requested_record::text)
  ON CONFLICT (source_id,record_id) DO UPDATE SET source_path=EXCLUDED.source_path;
  GET DIAGNOSTICS inserted_rows=ROW_COUNT;
  IF inserted_rows=1 OR EXISTS (SELECT 1 FROM app.source_record_lineage l
    WHERE l.source_id=requested_source AND l.record_id=requested_record
      AND l.source_path=requested_path AND l.organization_id=app.active_org()
      AND l.project_id=app.active_project()) THEN RETURN true; END IF;
  RAISE EXCEPTION 'source record link denied';
END;
$$;
REVOKE ALL ON FUNCTION app.link_source_record(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.link_source_record(uuid,uuid,text) TO context_app;
