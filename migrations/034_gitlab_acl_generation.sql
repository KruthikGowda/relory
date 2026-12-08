-- Bind each remote GitLab ACL check to the exact membership/mapping snapshot
-- the worker inspected. An intervening admin change must keep the source shut.
ALTER TABLE app.source_registry
  ADD COLUMN gitlab_acl_generation bigint NOT NULL DEFAULT 0;

DROP FUNCTION app.worker_gitlab_acl_inputs();
CREATE FUNCTION app.worker_gitlab_acl_inputs()
RETURNS TABLE(
  source_id uuid,
  source_ref text,
  subject_id uuid,
  gitlab_user_id bigint,
  acl_generation bigint
)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.id,s.source_ref,m.subject_id,x.gitlab_user_id,s.gitlab_acl_generation
  FROM app.source_registry s
  JOIN app.memberships m ON m.organization_id=s.organization_id AND m.project_id=s.project_id
  LEFT JOIN app.source_gitlab_subjects x ON x.source_id=s.id AND x.subject_id=m.subject_id
    AND x.organization_id=m.organization_id AND x.project_id=m.project_id
  WHERE s.project_id=app.worker_active_project() AND s.source_type='gitlab_project'
    AND s.state='registered' AND s.provider_credential_ciphertext IS NOT NULL
  ORDER BY s.id,m.subject_id,x.gitlab_user_id LIMIT 1001;
$$;
REVOKE ALL ON FUNCTION app.worker_gitlab_acl_inputs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_gitlab_acl_inputs() TO context_worker;

DROP FUNCTION app.worker_set_gitlab_acl(uuid,boolean);
CREATE FUNCTION app.worker_set_gitlab_acl(
  requested_source uuid,
  expected_generation bigint,
  authorized boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF requested_source IS NULL OR expected_generation IS NULL OR authorized IS NULL THEN
    RAISE EXCEPTION 'invalid ACL result';
  END IF;
  IF authorized AND (
    NOT EXISTS (SELECT 1 FROM app.memberships m
      JOIN app.source_registry s ON s.organization_id=m.organization_id AND s.project_id=m.project_id
      WHERE s.id=requested_source AND s.project_id=app.worker_active_project())
    OR EXISTS (SELECT 1 FROM app.memberships m
      JOIN app.source_registry s ON s.organization_id=m.organization_id AND s.project_id=m.project_id
      WHERE s.id=requested_source AND s.project_id=app.worker_active_project()
        AND NOT EXISTS (SELECT 1 FROM app.source_gitlab_subjects x
          WHERE x.source_id=s.id AND x.subject_id=m.subject_id
            AND x.organization_id=m.organization_id AND x.project_id=m.project_id))
  ) THEN
    authorized:=false;
  END IF;
  UPDATE app.source_registry SET gitlab_acl_authorized=authorized,
    gitlab_acl_checked_at=clock_timestamp(),all_project_members_authorized=authorized,
    updated_at=clock_timestamp()
  WHERE id=requested_source AND project_id=app.worker_active_project()
    AND source_type='gitlab_project' AND state='registered'
    AND gitlab_acl_generation=expected_generation;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION app.worker_set_gitlab_acl(uuid,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_set_gitlab_acl(uuid,bigint,boolean) TO context_worker;

CREATE OR REPLACE FUNCTION app.invalidate_gitlab_acl_on_membership_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org_id uuid; proj_id uuid; affected_subject uuid;
BEGIN
  IF TG_OP='DELETE' THEN
    org_id:=OLD.organization_id; proj_id:=OLD.project_id; affected_subject:=OLD.subject_id;
  ELSE
    org_id:=NEW.organization_id; proj_id:=NEW.project_id; affected_subject:=NEW.subject_id;
  END IF;
  WITH changed AS (
    UPDATE app.source_registry SET gitlab_acl_generation=gitlab_acl_generation+1,
      gitlab_acl_authorized=false,gitlab_acl_checked_at=NULL,all_project_members_authorized=false,
      updated_at=clock_timestamp()
    WHERE organization_id=org_id AND project_id=proj_id AND source_type='gitlab_project'
      AND state='registered'
    RETURNING organization_id,project_id,id,source_ref
  )
  INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
  SELECT c.organization_id,c.project_id,affected_subject,c.id,'source.visibility.invalidate',
    jsonb_build_object('source_ref',c.source_ref,'reason','project_membership_changed') FROM changed c;
  IF TG_OP='UPDATE' AND (NEW.organization_id IS DISTINCT FROM OLD.organization_id
      OR NEW.project_id IS DISTINCT FROM OLD.project_id) THEN
    WITH changed AS (
      UPDATE app.source_registry SET gitlab_acl_generation=gitlab_acl_generation+1,
        gitlab_acl_authorized=false,gitlab_acl_checked_at=NULL,all_project_members_authorized=false,
        updated_at=clock_timestamp()
      WHERE organization_id=OLD.organization_id AND project_id=OLD.project_id
        AND source_type='gitlab_project' AND state='registered'
      RETURNING organization_id,project_id,id,source_ref
    )
    INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
    SELECT c.organization_id,c.project_id,OLD.subject_id,c.id,'source.visibility.invalidate',
      jsonb_build_object('source_ref',c.source_ref,'reason','project_membership_changed') FROM changed c;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.invalidate_gitlab_acl_on_membership_change() FROM PUBLIC;

CREATE FUNCTION app.invalidate_gitlab_acl_on_mapping_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE src_id uuid; org_id uuid; proj_id uuid; subject uuid; ref text;
BEGIN
  IF TG_OP='DELETE' THEN
    src_id:=OLD.source_id; org_id:=OLD.organization_id; proj_id:=OLD.project_id; subject:=OLD.subject_id;
  ELSE
    src_id:=NEW.source_id; org_id:=NEW.organization_id; proj_id:=NEW.project_id; subject:=NEW.subject_id;
  END IF;
  UPDATE app.source_registry SET gitlab_acl_generation=gitlab_acl_generation+1,
    gitlab_acl_authorized=false,gitlab_acl_checked_at=NULL,all_project_members_authorized=false,
    updated_at=clock_timestamp()
  WHERE id=src_id AND organization_id=org_id AND project_id=proj_id
    AND source_type='gitlab_project' AND state='registered'
  RETURNING source_ref INTO ref;
  IF FOUND THEN
    INSERT INTO app.operator_events(
      organization_id,project_id,subject_id,target_id,operation,details
    ) VALUES(
      org_id,proj_id,subject,src_id,'source.visibility.invalidate',
      jsonb_build_object('source_ref',ref,'reason','gitlab_mapping_changed')
    );
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.invalidate_gitlab_acl_on_mapping_change() FROM PUBLIC;
CREATE TRIGGER source_gitlab_acl_mapping_insert AFTER INSERT ON app.source_gitlab_subjects
FOR EACH ROW EXECUTE FUNCTION app.invalidate_gitlab_acl_on_mapping_change();
CREATE TRIGGER source_gitlab_acl_mapping_delete AFTER DELETE ON app.source_gitlab_subjects
FOR EACH ROW EXECUTE FUNCTION app.invalidate_gitlab_acl_on_mapping_change();
CREATE TRIGGER source_gitlab_acl_mapping_update
AFTER UPDATE OF organization_id,project_id,source_id,subject_id,gitlab_user_id
ON app.source_gitlab_subjects
FOR EACH ROW EXECUTE FUNCTION app.invalidate_gitlab_acl_on_mapping_change();

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog
AS $$
  SELECT
    EXISTS (SELECT 1 FROM public.schema_migrations WHERE name='034_gitlab_acl_generation')
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.rate_limit_buckets') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND to_regprocedure('app.worker_set_gitlab_acl(uuid,bigint,boolean)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='sessions' AND column_name='created_at'
    )
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='feed_cursors' AND column_name='last_record_id'
    )
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
