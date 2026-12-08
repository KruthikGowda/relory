ALTER TABLE app.source_registry
  ADD COLUMN webhook_secret_hash text CHECK (
    webhook_secret_hash IS NULL OR webhook_secret_hash ~ '^[0-9a-f]{64}$'
  );
UPDATE app.source_registry SET state='disabled',updated_at=clock_timestamp()
  WHERE source_type='gitlab_project' AND webhook_secret_hash IS NULL;
ALTER TABLE app.source_registry ADD CONSTRAINT gitlab_source_secret_required CHECK (
    (source_type='gitlab_project' AND webhook_secret_hash IS NOT NULL)
    OR (source_type='gitlab_project' AND state='disabled' AND webhook_secret_hash IS NULL)
    OR (source_type='slack_channel' AND webhook_secret_hash IS NULL)
  );

CREATE TABLE app.gitlab_deliveries (
  source_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type='push'),
  commit_sha text NOT NULL CHECK (commit_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  ref text NOT NULL CHECK (length(ref) BETWEEN 11 AND 256 AND left(ref,11)='refs/heads/'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processing','complete','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source_id,delivery_id),
  FOREIGN KEY (organization_id,project_id,source_id)
    REFERENCES app.source_registry(organization_id,project_id,id)
);
CREATE INDEX gitlab_deliveries_pending ON app.gitlab_deliveries(received_at)
  WHERE state IN ('pending','failed');
REVOKE ALL ON app.gitlab_deliveries FROM PUBLIC, context_app;

CREATE FUNCTION app.accept_gitlab_push(
  requested_source uuid,
  received_secret_hash text,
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
     AND webhook_secret_hash=received_secret_hash AND source_ref=event_project_ref;
  IF NOT FOUND OR length(received_secret_hash)<>64 OR delivery IS NULL OR event_name<>'Push Hook'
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
REVOKE ALL ON FUNCTION app.accept_gitlab_push(uuid,text,uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.accept_gitlab_push(uuid,text,uuid,text,text,text,text) TO context_app;
