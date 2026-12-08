ALTER TABLE app.source_registry
  ADD COLUMN all_project_members_authorized boolean NOT NULL DEFAULT false;

-- Existing source-derived context has no recorded all-members authorization proof.
-- Disable and scrub it before the new default-closed gate can be relied on.
UPDATE app.source_registry SET state='disabled',updated_at=clock_timestamp()
WHERE source_type='gitlab_project' AND state='registered';

CREATE FUNCTION app.clear_source_visibility_attestation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.state='disabled' THEN NEW.all_project_members_authorized=false; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.clear_source_visibility_attestation() FROM PUBLIC;
CREATE TRIGGER source_visibility_attestation_disabled
BEFORE UPDATE OF state ON app.source_registry
FOR EACH ROW EXECUTE FUNCTION app.clear_source_visibility_attestation();

CREATE OR REPLACE FUNCTION app.gitlab_signing_material(requested_source uuid)
RETURNS TABLE (nonce bytea,ciphertext bytea,auth_tag bytea)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.webhook_secret_nonce,s.webhook_secret_ciphertext,s.webhook_secret_tag
  FROM app.source_registry s
  WHERE s.id=requested_source AND s.source_type='gitlab_project'
    AND s.state='registered' AND s.all_project_members_authorized
    AND s.webhook_secret_ciphertext IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.gitlab_signing_material(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.gitlab_signing_material(uuid) TO context_app;

CREATE OR REPLACE FUNCTION app.accept_gitlab_push(
  requested_source uuid,delivery uuid,event_project_ref text,event_name text,
  commit_sha text,branch_ref text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE source_row app.source_registry; inserted integer;
BEGIN
  SELECT * INTO source_row FROM app.source_registry
   WHERE id=requested_source AND source_type='gitlab_project' AND state='registered'
     AND all_project_members_authorized AND webhook_secret_ciphertext IS NOT NULL
     AND source_ref=event_project_ref;
  IF NOT FOUND OR delivery IS NULL OR event_name<>'Push Hook'
    OR commit_sha IS NULL OR commit_sha !~ '^([0-9a-f]{40}|[0-9a-f]{64})$'
    OR branch_ref IS NULL OR branch_ref !~ '^refs/heads/[^[:cntrl:]]{1,245}$' THEN
    RETURN NULL;
  END IF;
  INSERT INTO app.gitlab_deliveries(
    source_id,delivery_id,organization_id,project_id,event_type,commit_sha,ref
  ) VALUES (
    source_row.id,delivery,source_row.organization_id,source_row.project_id,'push',commit_sha,branch_ref
  ) ON CONFLICT(source_id,delivery_id) DO NOTHING;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  RETURN inserted=1;
END;
$$;
REVOKE ALL ON FUNCTION app.accept_gitlab_push(uuid,uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.accept_gitlab_push(uuid,uuid,text,text,text,text) TO context_app;

CREATE OR REPLACE FUNCTION app.source_provider_credential(requested_source uuid)
RETURNS TABLE (nonce bytea,ciphertext bytea,auth_tag bytea)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.provider_credential_nonce,s.provider_credential_ciphertext,s.provider_credential_tag
  FROM app.source_registry s
  WHERE s.id=requested_source AND s.state='registered' AND s.all_project_members_authorized
    AND s.project_id=app.worker_active_project()
    AND s.provider_credential_ciphertext IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.source_provider_credential(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_provider_credential(uuid) TO context_worker;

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
  FROM app.source_registry s
  WHERE s.id=d.source_id AND d.project_id=requested_project
    AND s.source_type='gitlab_project'
    AND ((s.state='disabled' AND (d.state IN ('pending','processing')
        OR (d.state='failed' AND d.last_error_code IS DISTINCT FROM 'source_disabled')))
      OR (d.state='processing' AND d.lease_until<=clock_timestamp() AND d.attempts>=5));

  RETURN QUERY
  WITH picked AS (
    SELECT d.source_id,d.delivery_id FROM app.gitlab_deliveries d
    JOIN app.source_registry s ON s.id=d.source_id
    WHERE d.project_id=requested_project AND s.source_type='gitlab_project'
      AND s.state='registered' AND s.all_project_members_authorized
      AND s.provider_credential_ciphertext IS NOT NULL AND d.attempts<5 AND (
        (d.state IN ('pending','failed') AND d.next_attempt_at<=clock_timestamp())
        OR (d.state='processing' AND d.lease_until<=clock_timestamp())
      )
    ORDER BY d.received_at,d.source_id,d.delivery_id
    LIMIT batch_size FOR UPDATE OF d SKIP LOCKED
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

CREATE OR REPLACE FUNCTION app.source_candidate_source(requested_source uuid)
RETURNS TABLE (project_id uuid,source_ref text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  RETURN QUERY SELECT s.project_id,s.source_ref FROM app.source_registry s
    WHERE s.id=requested_source AND s.source_type='gitlab_project' AND s.state='registered'
      AND s.all_project_members_authorized
      AND s.organization_id=app.active_org() AND s.project_id=app.active_project()
      AND app.source_publisher_session()
    FOR SHARE OF s;
END;
$$;
REVOKE ALL ON FUNCTION app.source_candidate_source(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.source_candidate_source(uuid) TO context_app;

ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','project.reusable.set',
  'session.create','session.revoke','source.register','source.visibility.confirm',
  'source.disable','source.credential.set','source.credential.clear','worker.bind','worker.unbind',
  'retention.purge','deletion.replay','deletion.import'
));
