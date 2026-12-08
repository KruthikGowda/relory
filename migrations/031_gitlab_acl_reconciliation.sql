ALTER TABLE app.source_registry
  ADD COLUMN gitlab_acl_authorized boolean NOT NULL DEFAULT false,
  ADD COLUMN gitlab_acl_checked_at timestamptz;

CREATE TABLE app.source_gitlab_subjects (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  gitlab_user_id bigint NOT NULL CHECK (gitlab_user_id > 0),
  linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source_id, subject_id, gitlab_user_id),
  FOREIGN KEY (organization_id, project_id, source_id)
    REFERENCES app.source_registry(organization_id, project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, subject_id)
    REFERENCES app.subjects(organization_id, id) ON DELETE CASCADE
);
REVOKE ALL ON app.source_gitlab_subjects FROM PUBLIC, context_app, context_worker;

CREATE FUNCTION app.purge_source_gitlab_subjects_on_disable() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.state='disabled' AND OLD.state IS DISTINCT FROM NEW.state THEN
    DELETE FROM app.source_gitlab_subjects WHERE source_id=NEW.id;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.purge_source_gitlab_subjects_on_disable() FROM PUBLIC;
CREATE TRIGGER source_gitlab_subjects_disabled AFTER UPDATE OF state ON app.source_registry
FOR EACH ROW EXECUTE FUNCTION app.purge_source_gitlab_subjects_on_disable();

CREATE FUNCTION app.worker_gitlab_acl_inputs()
RETURNS TABLE(source_id uuid, source_ref text, subject_id uuid, gitlab_user_id bigint)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.id,s.source_ref,m.subject_id,x.gitlab_user_id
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

CREATE FUNCTION app.worker_set_gitlab_acl(requested_source uuid,authorized boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF requested_source IS NULL OR authorized IS NULL THEN RAISE EXCEPTION 'invalid ACL result'; END IF;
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
    AND source_type='gitlab_project' AND state='registered';
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION app.worker_set_gitlab_acl(uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_set_gitlab_acl(uuid,boolean) TO context_worker;

CREATE FUNCTION app.invalidate_gitlab_acl_on_membership_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org_id uuid; proj_id uuid;
BEGIN
  IF TG_OP='DELETE' THEN org_id:=OLD.organization_id; proj_id:=OLD.project_id;
  ELSE org_id:=NEW.organization_id; proj_id:=NEW.project_id; END IF;
  WITH changed AS (
    UPDATE app.source_registry SET gitlab_acl_authorized=false,gitlab_acl_checked_at=NULL,
      all_project_members_authorized=false,updated_at=clock_timestamp()
    WHERE organization_id=org_id AND project_id=proj_id AND source_type='gitlab_project'
      AND state='registered' AND (gitlab_acl_authorized OR all_project_members_authorized)
    RETURNING organization_id,project_id,id,source_ref
  )
  INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
  SELECT c.organization_id,c.project_id,
    CASE WHEN TG_OP='DELETE' THEN OLD.subject_id ELSE NEW.subject_id END,
    c.id,'source.visibility.invalidate',
    jsonb_build_object('source_ref',c.source_ref,'reason','project_membership_changed')
  FROM changed c;
  IF TG_OP='UPDATE' AND (NEW.organization_id IS DISTINCT FROM OLD.organization_id
      OR NEW.project_id IS DISTINCT FROM OLD.project_id) THEN
    WITH changed AS (
      UPDATE app.source_registry SET gitlab_acl_authorized=false,gitlab_acl_checked_at=NULL,
        all_project_members_authorized=false,updated_at=clock_timestamp()
      WHERE organization_id=OLD.organization_id AND project_id=OLD.project_id
        AND source_type='gitlab_project' AND state='registered'
        AND (gitlab_acl_authorized OR all_project_members_authorized)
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
DROP TRIGGER membership_source_visibility_insert ON app.memberships;
DROP TRIGGER membership_source_visibility_delete ON app.memberships;
DROP TRIGGER membership_source_visibility_scope_update ON app.memberships;
CREATE TRIGGER membership_gitlab_acl_insert AFTER INSERT ON app.memberships
FOR EACH ROW EXECUTE FUNCTION app.invalidate_gitlab_acl_on_membership_change();
CREATE TRIGGER membership_gitlab_acl_delete AFTER DELETE ON app.memberships
FOR EACH ROW EXECUTE FUNCTION app.invalidate_gitlab_acl_on_membership_change();
CREATE TRIGGER membership_gitlab_acl_scope_update AFTER UPDATE OF organization_id,project_id,subject_id
ON app.memberships FOR EACH ROW EXECUTE FUNCTION app.invalidate_gitlab_acl_on_membership_change();

CREATE OR REPLACE FUNCTION app.source_provider_credential(requested_source uuid)
RETURNS TABLE (nonce bytea,ciphertext bytea,auth_tag bytea)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.provider_credential_nonce,s.provider_credential_ciphertext,s.provider_credential_tag
  FROM app.source_registry s WHERE s.id=requested_source AND s.state='registered'
    AND s.project_id=app.worker_active_project() AND s.provider_credential_ciphertext IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.source_provider_credential(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_provider_credential(uuid) TO context_worker;

CREATE OR REPLACE FUNCTION app.worker_gitlab_sources()
RETURNS TABLE (source_id uuid,source_ref text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.id,s.source_ref FROM app.source_registry s
  WHERE s.project_id=app.worker_active_project() AND s.source_type='gitlab_project'
    AND s.state='registered' AND s.all_project_members_authorized
    AND s.gitlab_acl_authorized AND s.gitlab_acl_checked_at>clock_timestamp()-interval '15 minutes'
    AND s.provider_credential_ciphertext IS NOT NULL ORDER BY s.id LIMIT 101;
$$;
REVOKE ALL ON FUNCTION app.worker_gitlab_sources() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_gitlab_sources() TO context_worker;

CREATE OR REPLACE FUNCTION app.worker_gitlab_source_paths(requested_source uuid)
RETURNS TABLE (source_path text,content_sha256 text,commit_sha text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT l.source_path,l.source_content_sha256,l.source_commit_sha FROM app.source_registry s
  JOIN app.source_record_lineage l ON l.source_id=s.id AND l.organization_id=s.organization_id
    AND l.project_id=s.project_id
  WHERE s.id=requested_source AND s.project_id=app.worker_active_project()
    AND s.source_type='gitlab_project' AND s.state='registered'
    AND s.all_project_members_authorized AND s.gitlab_acl_authorized
    AND s.gitlab_acl_checked_at>clock_timestamp()-interval '15 minutes'
    AND l.source_path IS NOT NULL ORDER BY l.source_path LIMIT 201;
$$;
REVOKE ALL ON FUNCTION app.worker_gitlab_source_paths(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_gitlab_source_paths(uuid) TO context_worker;

CREATE OR REPLACE FUNCTION app.source_record_visible(requested_record uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM app.source_record_lineage l LEFT JOIN app.source_registry s
      ON s.id=l.source_id AND s.organization_id=l.organization_id AND s.project_id=l.project_id
    WHERE l.record_id=requested_record AND l.organization_id=app.active_org()
      AND (s.id IS NULL OR s.state<>'registered' OR NOT s.all_project_members_authorized
        OR NOT s.gitlab_acl_authorized OR s.gitlab_acl_checked_at IS NULL
        OR s.gitlab_acl_checked_at<=clock_timestamp()-interval '15 minutes')
  );
$$;
REVOKE ALL ON FUNCTION app.source_record_visible(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_record_visible(uuid) TO context_app;

CREATE OR REPLACE FUNCTION app.feed_epoch() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT md5(COALESCE(string_agg(
    p.id::text || ':' || p.auth_epoch::text || ':' || p.share_contracts::text || ':'
      || p.share_reusable_context::text || ':' || COALESCE((
        SELECT string_agg(s.id::text || ':' || s.state || ':' || s.all_project_members_authorized::text
          || ':' || s.gitlab_acl_authorized::text || ':' || CASE
            WHEN s.gitlab_acl_checked_at IS NULL
              OR s.gitlab_acl_checked_at<=clock_timestamp()-interval '15 minutes'
            THEN 'stale' ELSE 'fresh' END,
          ',' ORDER BY s.id) FROM app.source_registry s
        WHERE s.organization_id=p.organization_id AND s.project_id=p.id AND s.source_type='gitlab_project'
      ),''), ',' ORDER BY p.id),''))
  FROM app.projects p WHERE p.id=app.active_project() OR p.id IN (
    SELECT d.provider_project_id FROM app.dependencies d
    WHERE d.organization_id=app.active_org() AND d.consumer_project_id=app.active_project()
  );
$$;
REVOKE ALL ON FUNCTION app.feed_epoch() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.feed_epoch() TO context_app;

CREATE OR REPLACE FUNCTION app.source_candidate_source(requested_source uuid)
RETURNS TABLE (project_id uuid,source_ref text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  RETURN QUERY SELECT s.project_id,s.source_ref FROM app.source_registry s
  WHERE s.id=requested_source AND s.source_type='gitlab_project' AND s.state='registered'
    AND s.all_project_members_authorized AND s.gitlab_acl_authorized
    AND s.gitlab_acl_checked_at>clock_timestamp()-interval '15 minutes'
    AND s.organization_id=app.active_org() AND s.project_id=app.active_project()
    AND app.source_publisher_session() FOR UPDATE OF s;
END;
$$;
REVOKE ALL ON FUNCTION app.source_candidate_source(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_candidate_source(uuid) TO context_app;

CREATE OR REPLACE FUNCTION app.claim_gitlab_deliveries(
  requested_project uuid,batch_size integer,lease_seconds integer
) RETURNS TABLE (
  source_id uuid,delivery_id uuid,organization_id uuid,project_id uuid,source_ref text,
  commit_sha text,branch_ref text,attempt integer,lease_token uuid,lease_until timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF requested_project IS NULL OR requested_project IS DISTINCT FROM app.worker_active_project()
    OR batch_size IS NULL OR batch_size<1 OR batch_size>20
    OR lease_seconds IS NULL OR lease_seconds<30 OR lease_seconds>600 THEN
    RAISE EXCEPTION 'invalid worker bounds' USING ERRCODE='22023';
  END IF;
  UPDATE app.gitlab_deliveries d SET state='failed',lease_token=NULL,lease_until=NULL,
    next_attempt_at=NULL,last_error_code=CASE WHEN s.state='disabled'
      THEN 'source_disabled' ELSE 'attempt_limit' END
  FROM app.source_registry s WHERE s.id=d.source_id AND d.project_id=requested_project
    AND s.source_type='gitlab_project'
    AND ((s.state='disabled' AND (d.state IN ('pending','processing')
        OR (d.state='failed' AND d.last_error_code IS DISTINCT FROM 'source_disabled')))
      OR (d.state='processing' AND d.lease_until<=clock_timestamp() AND d.attempts>=5));
  RETURN QUERY
  WITH picked AS (
    SELECT d.source_id,d.delivery_id FROM app.gitlab_deliveries d
    JOIN app.source_registry s ON s.id=d.source_id
    WHERE d.project_id=requested_project AND s.source_type='gitlab_project'
      AND s.state='registered' AND s.all_project_members_authorized AND s.gitlab_acl_authorized
      AND s.gitlab_acl_checked_at>clock_timestamp()-interval '15 minutes'
      AND s.provider_credential_ciphertext IS NOT NULL AND d.attempts<5 AND (
        (d.state IN ('pending','failed') AND d.next_attempt_at<=clock_timestamp())
        OR (d.state='processing' AND d.lease_until<=clock_timestamp())
      )
      AND NOT EXISTS (SELECT 1 FROM app.gitlab_deliveries active
        WHERE active.source_id=d.source_id AND active.delivery_id<>d.delivery_id
          AND active.state='processing' AND active.lease_until>clock_timestamp())
      AND NOT EXISTS (SELECT 1 FROM app.gitlab_deliveries earlier
        WHERE earlier.source_id=d.source_id AND earlier.delivery_id<>d.delivery_id
          AND earlier.attempts<5 AND earlier.state IN ('pending','failed','processing')
          AND (earlier.received_at,earlier.delivery_id)<(d.received_at,d.delivery_id))
    ORDER BY d.received_at,d.source_id,d.delivery_id LIMIT batch_size FOR UPDATE OF d SKIP LOCKED
  )
  UPDATE app.gitlab_deliveries d SET state='processing',attempts=d.attempts+1,
    lease_token=gen_random_uuid(),lease_until=clock_timestamp()+make_interval(secs=>lease_seconds),
    next_attempt_at=NULL,last_error_code=NULL
  FROM picked p,app.source_registry s
  WHERE d.source_id=p.source_id AND d.delivery_id=p.delivery_id AND s.id=d.source_id
  RETURNING d.source_id,d.delivery_id,d.organization_id,d.project_id,s.source_ref,
    d.commit_sha,d.ref,d.attempts,d.lease_token,d.lease_until;
END;
$$;
REVOKE ALL ON FUNCTION app.claim_gitlab_deliveries(uuid,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.claim_gitlab_deliveries(uuid,integer,integer) TO context_worker;

ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','project.reusable.set',
  'session.create','session.revoke','source.register','source.visibility.confirm',
  'source.visibility.invalidate','source.disable','source.credential.set','source.credential.clear',
  'worker.bind','worker.unbind','retention.purge','deletion.replay','deletion.import',
  'source.gitlab_user.link','source.gitlab_user.unlink'
));
