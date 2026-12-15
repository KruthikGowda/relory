-- Optional operator-managed ceilings for explicit project exploration.
CREATE TABLE app.project_exploration_limits (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  reader_hops smallint NOT NULL CHECK (reader_hops BETWEEN 0 AND 3),
  contributor_hops smallint NOT NULL CHECK (contributor_hops BETWEEN 0 AND 3),
  maintainer_hops smallint NOT NULL CHECK (maintainer_hops BETWEEN 0 AND 3),
  PRIMARY KEY (project_id),
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id)
);
CREATE TABLE app.project_exploration_exceptions (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  target_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('reader','contributor','maintainer')),
  max_hops smallint NOT NULL CHECK (max_hops BETWEEN 2 AND 3),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (project_id,target_id,subject_id),
  CHECK (project_id<>target_id),
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id),
  FOREIGN KEY (organization_id,target_id) REFERENCES app.projects(organization_id,id),
  FOREIGN KEY (organization_id,subject_id) REFERENCES app.subjects(organization_id,id)
);
REVOKE ALL ON app.project_exploration_limits,app.project_exploration_exceptions FROM PUBLIC,context_app;

CREATE OR REPLACE FUNCTION app.authorized_exploration_project(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH RECURSIVE actor AS (
   SELECT m.organization_id,m.project_id,m.subject_id,m.role,
     CASE m.role WHEN 'reader' THEN l.reader_hops
       WHEN 'contributor' THEN l.contributor_hops
       WHEN 'maintainer' THEN l.maintainer_hops END AS base_hops
   FROM app.memberships m
   LEFT JOIN app.project_exploration_limits l ON l.project_id=m.project_id AND l.organization_id=m.organization_id
   WHERE m.organization_id=app.active_org()
     AND m.project_id=app.active_project()
     AND m.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
 ), limits AS (
   SELECT a.*,
     CASE WHEN a.base_hops>0 AND e.max_hops IS NOT NULL THEN greatest(a.base_hops,least(a.base_hops+1,e.max_hops))
       ELSE a.base_hops END AS max_hops
   FROM actor a LEFT JOIN app.project_exploration_exceptions e
     ON e.organization_id=a.organization_id AND e.project_id=a.project_id AND e.target_id=target
     AND e.subject_id=a.subject_id AND e.role=a.role AND e.expires_at>statement_timestamp()
 ), path(project_id,hops) AS (
   SELECT l.project_id,0 FROM limits l WHERE l.max_hops IS NOT NULL
   UNION
   SELECT d.provider_project_id,p.hops+1
   FROM path p CROSS JOIN limits l
   JOIN app.dependencies d ON d.organization_id=l.organization_id
   JOIN app.memberships member ON member.organization_id=l.organization_id
      AND member.project_id=d.provider_project_id AND member.subject_id=l.subject_id
   WHERE d.consumer_project_id=p.project_id AND p.hops<l.max_hops
 )
 SELECT current_setting('app.discovery_mode',true)='authorized_projects'
   AND app.live_session('context:read') AND app.live_session('context:explore')
   AND NOT app.source_publisher_session()
   AND EXISTS(
     SELECT 1 FROM limits l
     JOIN app.memberships m ON m.organization_id=l.organization_id AND m.subject_id=l.subject_id
       AND m.project_id=target
     WHERE app.project_recovery_ready(m.project_id)
       AND (l.max_hops IS NULL OR EXISTS(SELECT 1 FROM path WHERE project_id=target))
   );
$$;
REVOKE ALL ON FUNCTION app.authorized_exploration_project(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.authorized_exploration_project(uuid) TO context_app;

CREATE FUNCTION app.health_ready_083() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_082()
 AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='083_project_exploration_hops')
 AND to_regclass('app.project_exploration_limits') IS NOT NULL
 AND to_regclass('app.project_exploration_exceptions') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.health_ready_083() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_083() TO context_app;
