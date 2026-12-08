ALTER TABLE app.source_record_lineage
  ADD COLUMN source_commit_sha text CHECK (
    source_commit_sha IS NULL OR source_commit_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
  ),
  ADD COLUMN source_content_sha256 text CHECK (
    source_content_sha256 IS NULL OR source_content_sha256 ~ '^[0-9a-f]{64}$'
  );

UPDATE app.source_record_lineage l SET
  source_commit_sha=(regexp_match(v.content,'Commit: ([0-9a-f]{40,64})'))[1],
  source_content_sha256=(regexp_match(v.content,'Content SHA-256: ([0-9a-f]{64})'))[1]
FROM app.records r JOIN app.record_versions v
  ON v.record_id=r.id AND v.version=r.current_version
WHERE l.record_id=r.id AND l.source_path IS NOT NULL;

DROP FUNCTION app.source_record_for_path(uuid,text);
CREATE FUNCTION app.source_record_for_path(requested_source uuid,requested_path text)
RETURNS TABLE (record_id uuid,current_version integer,content_sha256 text,state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT app.source_publisher_session() THEN RAISE EXCEPTION 'forbidden'; END IF;
  RETURN QUERY
    SELECT r.id,r.current_version,l.source_content_sha256,r.state
    FROM app.source_registry s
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

DROP FUNCTION app.link_source_record(uuid,uuid,text);
CREATE FUNCTION app.link_source_record(
  requested_source uuid,requested_record uuid,requested_path text,
  requested_commit_sha text,requested_content_sha256 text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE inserted_rows integer;
BEGIN
  IF NOT app.source_publisher_session()
    OR requested_commit_sha !~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
    OR requested_content_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  INSERT INTO app.source_record_lineage(
    organization_id,project_id,source_id,record_id,source_path,source_commit_sha,source_content_sha256
  )
  SELECT app.active_org(),app.active_project(),s.id,r.id,requested_path,
    requested_commit_sha,requested_content_sha256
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
  ON CONFLICT (source_id,record_id) DO UPDATE SET
    source_path=EXCLUDED.source_path,source_commit_sha=EXCLUDED.source_commit_sha,
    source_content_sha256=EXCLUDED.source_content_sha256;
  GET DIAGNOSTICS inserted_rows=ROW_COUNT;
  IF inserted_rows=1 OR EXISTS (SELECT 1 FROM app.source_record_lineage l
    WHERE l.source_id=requested_source AND l.record_id=requested_record
      AND l.source_path=requested_path AND l.source_commit_sha=requested_commit_sha
      AND l.source_content_sha256=requested_content_sha256
      AND l.organization_id=app.active_org() AND l.project_id=app.active_project()) THEN RETURN true; END IF;
  RAISE EXCEPTION 'source record link denied';
END;
$$;
REVOKE ALL ON FUNCTION app.link_source_record(uuid,uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.link_source_record(uuid,uuid,text,text,text) TO context_app;

CREATE FUNCTION app.worker_gitlab_sources()
RETURNS TABLE (source_id uuid,source_ref text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.id,s.source_ref FROM app.source_registry s
  WHERE s.project_id=app.worker_active_project() AND s.source_type='gitlab_project'
    AND s.state='registered' AND s.all_project_members_authorized
    AND s.provider_credential_ciphertext IS NOT NULL
  ORDER BY s.id LIMIT 101;
$$;
REVOKE ALL ON FUNCTION app.worker_gitlab_sources() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_gitlab_sources() TO context_worker;

CREATE FUNCTION app.worker_gitlab_source_paths(requested_source uuid)
RETURNS TABLE (source_path text,content_sha256 text,commit_sha text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT l.source_path,l.source_content_sha256,l.source_commit_sha FROM app.source_registry s
  JOIN app.source_record_lineage l ON l.source_id=s.id AND l.organization_id=s.organization_id
    AND l.project_id=s.project_id
  WHERE s.id=requested_source AND s.project_id=app.worker_active_project()
    AND s.source_type='gitlab_project' AND s.state='registered'
    AND s.all_project_members_authorized AND l.source_path IS NOT NULL
  ORDER BY l.source_path LIMIT 201;
$$;
REVOKE ALL ON FUNCTION app.worker_gitlab_source_paths(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_gitlab_source_paths(uuid) TO context_worker;
