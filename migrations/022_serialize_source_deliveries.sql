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
      AND NOT EXISTS (
        SELECT 1 FROM app.gitlab_deliveries active
        WHERE active.source_id=d.source_id AND active.delivery_id<>d.delivery_id
          AND active.state='processing' AND active.lease_until>clock_timestamp()
      )
      AND NOT EXISTS (
        SELECT 1 FROM app.gitlab_deliveries earlier
        WHERE earlier.source_id=d.source_id AND earlier.delivery_id<>d.delivery_id
          AND earlier.attempts<5 AND earlier.state IN ('pending','failed','processing')
          AND (earlier.received_at,earlier.delivery_id)<(d.received_at,d.delivery_id)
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
