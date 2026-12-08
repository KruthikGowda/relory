ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','session.create','session.revoke',
  'source.register','source.disable','source.credential.set','source.credential.clear',
  'worker.bind','worker.unbind'
));

CREATE TABLE app.worker_project_bindings (
  login_role text PRIMARY KEY CHECK (login_role ~ '^[a-z_][a-z0-9_]{0,62}$'),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  bound_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  bound_by text NOT NULL DEFAULT session_user,
  FOREIGN KEY (organization_id, project_id) REFERENCES app.projects(organization_id, id)
);
REVOKE ALL ON app.worker_project_bindings FROM PUBLIC, context_app, context_worker;

CREATE FUNCTION app.worker_active_project() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT b.project_id
  FROM app.worker_project_bindings b
  JOIN pg_roles r ON r.rolname=b.login_role
  WHERE b.login_role=session_user::text
    AND current_setting('role',true)='context_worker'
    AND pg_has_role(session_user,'context_worker','MEMBER')
    AND r.rolcanlogin;
$$;
REVOKE ALL ON FUNCTION app.worker_active_project() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.worker_active_project() TO context_worker;

CREATE OR REPLACE FUNCTION app.source_provider_credential(requested_source uuid)
RETURNS TABLE (nonce bytea,ciphertext bytea,auth_tag bytea)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.provider_credential_nonce,s.provider_credential_ciphertext,s.provider_credential_tag
  FROM app.source_registry s
  WHERE s.id=requested_source AND s.state='registered'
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
    next_attempt_at=NULL,
    last_error_code=CASE WHEN s.state='disabled' THEN 'source_disabled' ELSE 'attempt_limit' END
  FROM app.source_registry s
  WHERE s.id=d.source_id AND d.project_id=requested_project
    AND s.source_type='gitlab_project'
    AND ((s.state='disabled' AND (d.state IN ('pending','processing')
        OR (d.state='failed' AND d.last_error_code IS DISTINCT FROM 'source_disabled')))
      OR (d.state='processing' AND d.lease_until<=clock_timestamp() AND d.attempts>=5));

  RETURN QUERY
  WITH picked AS (
    SELECT d.source_id,d.delivery_id
    FROM app.gitlab_deliveries d
    JOIN app.source_registry s ON s.id=d.source_id
    WHERE d.project_id=requested_project
      AND s.source_type='gitlab_project' AND s.state='registered'
      AND s.provider_credential_ciphertext IS NOT NULL
      AND d.attempts<5 AND (
        (d.state IN ('pending','failed') AND d.next_attempt_at<=clock_timestamp())
        OR (d.state='processing' AND d.lease_until<=clock_timestamp())
      )
    ORDER BY d.received_at,d.source_id,d.delivery_id
    LIMIT batch_size
    FOR UPDATE OF d SKIP LOCKED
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

CREATE OR REPLACE FUNCTION app.finish_gitlab_delivery(
  requested_source uuid,requested_delivery uuid,requested_lease uuid,
  succeeded boolean,error_code text DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE matched integer;
BEGIN
  IF succeeded IS NULL OR (succeeded AND error_code IS NOT NULL)
    OR (NOT succeeded AND (error_code IS NULL OR error_code NOT IN (
      'provider_unavailable','source_unavailable','invalid_provider_response',
      'permission_denied','content_rejected','security_scan_unavailable',
      'candidate_too_large','fetch_incomplete'
    ))) THEN
    RAISE EXCEPTION 'invalid worker outcome' USING ERRCODE='22023';
  END IF;
  UPDATE app.gitlab_deliveries d SET
    state=CASE WHEN s.state='registered' AND succeeded THEN 'complete' ELSE 'failed' END,
    lease_token=NULL,lease_until=NULL,
    next_attempt_at=CASE WHEN s.state<>'registered' OR succeeded OR d.attempts>=5
      OR error_code NOT IN ('provider_unavailable','security_scan_unavailable') THEN NULL
      ELSE clock_timestamp()+make_interval(secs=>least(300,5*(1 << least(d.attempts-1,6)))) END,
    last_error_code=CASE WHEN s.state<>'registered' THEN 'source_disabled'
      WHEN succeeded THEN NULL
      WHEN d.attempts>=5 THEN 'attempt_limit' ELSE error_code END
  FROM app.source_registry s
  WHERE d.source_id=requested_source AND d.delivery_id=requested_delivery
    AND d.lease_token=requested_lease AND d.state='processing'
    AND d.lease_until>clock_timestamp() AND s.id=d.source_id
    AND d.project_id=app.worker_active_project();
  GET DIAGNOSTICS matched=ROW_COUNT;
  RETURN matched=1;
END;
$$;
REVOKE ALL ON FUNCTION app.finish_gitlab_delivery(uuid,uuid,uuid,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.finish_gitlab_delivery(uuid,uuid,uuid,boolean,text) TO context_worker;
