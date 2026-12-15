-- A small, personal tie breaker. No rows, subjects, counts or comments are disclosed.
-- Every score is specific to the live project, version and requesting subject.
CREATE INDEX context_feedback_personal_lookup ON app.context_feedback
  (organization_id,project_id,subject_id,record_id,version,created_at DESC);
CREATE FUNCTION app.knowledge_preference(requested uuid, requested_version integer)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT coalesce((
    SELECT CASE f.rating WHEN 'useful' THEN 1 WHEN 'incomplete' THEN 0 ELSE -1 END
    FROM app.context_feedback f
    JOIN app.records r ON r.id=f.record_id AND r.organization_id=f.organization_id
      AND r.project_id=f.project_id AND r.current_version=f.version
    JOIN app.record_versions v ON v.record_id=r.id AND v.version=r.current_version
    WHERE f.organization_id=app.active_org() AND f.project_id=app.active_project()
      AND f.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
      AND f.record_id=requested AND f.version=requested_version
      AND f.created_at>statement_timestamp()-interval '30 days'
      AND r.state IN ('accepted','proposed') AND r.expires_at>statement_timestamp()
      AND v.valid_from<=statement_timestamp() AND (v.valid_until IS NULL OR v.valid_until>statement_timestamp())
      AND app.live_session('context:read') AND NOT app.source_publisher_session()
      AND app.can_read_project(r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted,r.id)
      AND app.source_record_visible(r.id)
    ORDER BY f.created_at DESC,f.id DESC LIMIT 1
  ),0);
$$;
REVOKE ALL ON FUNCTION app.knowledge_preference(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.knowledge_preference(uuid,integer) TO context_app;
CREATE FUNCTION app.health_ready_093() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_092() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='093_knowledge_feedback');
$$;
REVOKE ALL ON FUNCTION app.health_ready_093() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_093() TO context_app;

-- Perform one bounded expansion at a time. Only screened, retained rows can
-- form the next frontier. The application re-reads endpoints under forced RLS.
CREATE FUNCTION app.knowledge_neighbors(seeds uuid[], skip_ids uuid[], kinds text[])
RETURNS TABLE(origin_id uuid,target_id uuid,target_version int,relation text,weight int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH scope AS MATERIALIZED (
   SELECT app.active_org() org,app.search_project_ids() projects
   WHERE cardinality(seeds) BETWEEN 1 AND 16 AND cardinality(skip_ids)<=128
     AND app.live_session('context:read') AND NOT app.source_publisher_session()
 ), first_hop AS MATERIALIZED (
   SELECT e.* FROM scope s JOIN app.knowledge_index_edges e
     ON e.organization_id=s.org AND e.project_id=ANY(s.projects)
   JOIN app.records r ON r.id=e.record_id AND r.current_version=e.version
     AND r.organization_id=e.organization_id AND r.project_id=e.project_id
   JOIN app.record_versions v ON v.record_id=r.id AND v.version=e.version
   WHERE e.record_id=ANY(seeds) AND e.entity_kind<>'concept'
     AND r.state IN ('proposed','accepted') AND NOT r.restricted
     AND r.expires_at>statement_timestamp() AND v.valid_from<=statement_timestamp()
     AND (v.valid_until IS NULL OR v.valid_until>statement_timestamp())
     AND app.can_read_project(r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted,r.id)
     AND app.source_record_visible(r.id)
 ), matches AS MATERIALIZED (
   SELECT a.record_id origin_id,b.record_id target_id,b.version target_version,a.entity_kind relation,
     CASE a.entity_kind WHEN 'method_api' THEN 100 WHEN 'path' THEN 95 WHEN 'component' THEN 90
       WHEN 'ticket' THEN 85 WHEN 'pr' THEN 75 ELSE 60 END weight
   FROM first_hop a CROSS JOIN scope s JOIN app.knowledge_index_edges b
     ON b.organization_id=s.org AND b.project_id=ANY(s.projects)
   WHERE b.entity_kind=a.entity_kind AND b.entity_hash=a.entity_hash
     AND (b.project_id=a.project_id OR b.entity_kind IN ('method_api','component','symbol','ticket'))
     AND b.record_id<>ALL(skip_ids) AND b.record_id<>a.record_id
     AND (b.record_id<>ALL(seeds) OR array_position(seeds,a.record_id)<array_position(seeds,b.record_id))
 ), authorized AS (
   SELECT DISTINCT ON (m.target_id) m.* FROM matches m
   JOIN app.records r ON r.id=m.target_id AND r.current_version=m.target_version
   JOIN app.record_versions v ON v.record_id=r.id AND v.version=m.target_version
   WHERE r.organization_id=app.active_org() AND NOT r.restricted
     AND r.state IN ('proposed','accepted') AND r.expires_at>statement_timestamp()
     AND v.valid_from<=statement_timestamp() AND (v.valid_until IS NULL OR v.valid_until>statement_timestamp())
     AND (kinds IS NULL OR r.kind=ANY(kinds))
     AND app.can_read_project(r.project_id,r.audience,r.state,r.kind,r.reusable_requested,r.restricted,r.id)
     AND app.source_record_visible(r.id)
   ORDER BY m.target_id,m.weight DESC,m.origin_id,m.relation
 )
 SELECT a.* FROM authorized a ORDER BY a.weight DESC,a.target_id LIMIT 16;
$$;
REVOKE ALL ON FUNCTION app.knowledge_neighbors(uuid[],uuid[],text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.knowledge_neighbors(uuid[],uuid[],text[]) TO context_app;
