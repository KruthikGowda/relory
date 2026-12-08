CREATE FUNCTION app.remove_source_path(requested_source uuid,requested_path text)
RETURNS TABLE (record_id uuid,version integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target app.records; next_version integer; removed_content constant text :=
  'This source contract was deleted; derived content was removed.';
BEGIN
  IF NOT app.source_publisher_session() OR NOT EXISTS (
    SELECT 1 FROM app.source_registry s WHERE s.id=requested_source
      AND s.organization_id=app.active_org() AND s.project_id=app.active_project()
      AND s.source_type='gitlab_project' AND s.state='registered'
      AND s.all_project_members_authorized
  ) THEN RAISE EXCEPTION 'forbidden'; END IF;

  SELECT r.* INTO target FROM app.source_record_lineage l
  JOIN app.records r ON r.id=l.record_id AND r.organization_id=l.organization_id
    AND r.project_id=l.project_id
  WHERE l.source_id=requested_source AND l.organization_id=app.active_org()
    AND l.project_id=app.active_project() AND l.source_path=requested_path
  FOR UPDATE OF r;
  IF NOT FOUND THEN RETURN; END IF;

  next_version := target.current_version+1;
  UPDATE app.record_versions SET title='Removed source-derived contract',
    content=removed_content,paths='{}'
  WHERE record_versions.record_id=target.id;
  UPDATE app.records SET current_version=next_version,state='revoked',audience='project'
    WHERE id=target.id;
  INSERT INTO app.record_versions(
    organization_id,project_id,record_id,version,title,content,paths,state,created_by
  ) VALUES (
    target.organization_id,target.project_id,target.id,next_version,
    'Removed source-derived contract',removed_content,'{}','revoked',target.created_by
  );
  UPDATE app.source_record_lineage l SET source_path=NULL
    WHERE l.source_id=requested_source AND l.record_id=target.id;
  PERFORM app.emit_change(target.id,next_version,'revoked');
  record_id := target.id;
  version := next_version;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION app.remove_source_path(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.remove_source_path(uuid,text) TO context_app;
