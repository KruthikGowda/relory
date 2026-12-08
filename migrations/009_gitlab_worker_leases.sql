ALTER TABLE app.gitlab_deliveries
  ADD COLUMN lease_token uuid,
  ADD COLUMN lease_until timestamptz,
  ADD COLUMN next_attempt_at timestamptz DEFAULT clock_timestamp(),
  ADD COLUMN last_error_code text CHECK (
    last_error_code IS NULL OR last_error_code IN (
      'provider_unavailable','source_unavailable','invalid_provider_response',
      'permission_denied','content_rejected','security_scan_unavailable',
      'candidate_too_large','fetch_incomplete','attempt_limit','source_disabled'
    )
  ),
  ADD CONSTRAINT gitlab_delivery_lease_valid CHECK (
    (state='processing' AND lease_token IS NOT NULL AND lease_until IS NOT NULL)
    OR (state<>'processing' AND lease_token IS NULL AND lease_until IS NULL)
  );
DROP INDEX app.gitlab_deliveries_pending;
CREATE INDEX gitlab_deliveries_claimable ON app.gitlab_deliveries(next_attempt_at,received_at)
  WHERE state IN ('pending','failed');
CREATE INDEX gitlab_deliveries_expired_leases ON app.gitlab_deliveries(lease_until)
  WHERE state='processing';

CREATE FUNCTION app.claim_gitlab_deliveries(requested_project uuid,batch_size integer,lease_seconds integer)
RETURNS TABLE (
  source_id uuid,delivery_id uuid,organization_id uuid,project_id uuid,source_ref text,
  commit_sha text,branch_ref text,attempt integer,lease_token uuid,lease_until timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF requested_project IS NULL OR batch_size IS NULL OR batch_size<1 OR batch_size>20
    OR lease_seconds IS NULL OR lease_seconds<30 OR lease_seconds>600 THEN
    RAISE EXCEPTION 'invalid worker bounds' USING ERRCODE='22023';
  END IF;

  UPDATE app.gitlab_deliveries d SET state='failed',lease_token=NULL,lease_until=NULL,
    next_attempt_at=NULL,
    last_error_code=CASE WHEN s.state='disabled' THEN 'source_disabled' ELSE 'attempt_limit' END
  FROM app.source_registry s
  WHERE s.id=d.source_id AND s.source_type='gitlab_project'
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

CREATE FUNCTION app.finish_gitlab_delivery(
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
    AND d.lease_until>clock_timestamp() AND s.id=d.source_id;
  GET DIAGNOSTICS matched=ROW_COUNT;
  RETURN matched=1;
END;
$$;
REVOKE ALL ON FUNCTION app.finish_gitlab_delivery(uuid,uuid,uuid,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.finish_gitlab_delivery(uuid,uuid,uuid,boolean,text) TO context_worker;
