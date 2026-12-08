ALTER TABLE app.source_registry DROP CONSTRAINT gitlab_source_secret_required;
ALTER TABLE app.source_registry DROP COLUMN webhook_secret_hash;
ALTER TABLE app.source_registry
  ADD COLUMN webhook_secret_ciphertext bytea CHECK (
    webhook_secret_ciphertext IS NULL OR octet_length(webhook_secret_ciphertext)=32
  ),
  ADD COLUMN webhook_secret_nonce bytea CHECK (
    webhook_secret_nonce IS NULL OR octet_length(webhook_secret_nonce)=12
  ),
  ADD COLUMN webhook_secret_tag bytea CHECK (
    webhook_secret_tag IS NULL OR octet_length(webhook_secret_tag)=16
  );
UPDATE app.source_registry SET state='disabled',updated_at=clock_timestamp()
  WHERE source_type='gitlab_project' AND webhook_secret_ciphertext IS NULL;
ALTER TABLE app.source_registry ADD CONSTRAINT source_secret_envelope_valid CHECK (
  (source_type='slack_channel' AND webhook_secret_ciphertext IS NULL
    AND webhook_secret_nonce IS NULL AND webhook_secret_tag IS NULL)
  OR (source_type='gitlab_project' AND (
    (webhook_secret_ciphertext IS NOT NULL AND webhook_secret_nonce IS NOT NULL
      AND webhook_secret_tag IS NOT NULL)
    OR (state='disabled' AND webhook_secret_ciphertext IS NULL
      AND webhook_secret_nonce IS NULL AND webhook_secret_tag IS NULL)
  ))
);

DROP FUNCTION app.accept_gitlab_push(uuid,text,uuid,text,text,text,text);

CREATE FUNCTION app.gitlab_signing_material(requested_source uuid)
RETURNS TABLE (nonce bytea,ciphertext bytea,auth_tag bytea)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT s.webhook_secret_nonce,s.webhook_secret_ciphertext,s.webhook_secret_tag
  FROM app.source_registry s
  WHERE s.id=requested_source AND s.source_type='gitlab_project'
    AND s.state='registered' AND s.webhook_secret_ciphertext IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.gitlab_signing_material(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.gitlab_signing_material(uuid) TO context_app;

CREATE FUNCTION app.accept_gitlab_push(
  requested_source uuid,
  delivery uuid,
  event_project_ref text,
  event_name text,
  commit_sha text,
  branch_ref text
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE source_row app.source_registry; inserted integer;
BEGIN
  SELECT * INTO source_row FROM app.source_registry
   WHERE id=requested_source AND source_type='gitlab_project' AND state='registered'
     AND webhook_secret_ciphertext IS NOT NULL AND source_ref=event_project_ref;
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
