CREATE TABLE app.source_record_lineage (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  source_id uuid NOT NULL,
  record_id uuid NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source_id, record_id),
  UNIQUE (record_id),
  FOREIGN KEY (organization_id, project_id, source_id)
    REFERENCES app.source_registry(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, record_id)
    REFERENCES app.records(organization_id, project_id, id)
);
REVOKE ALL ON app.source_record_lineage FROM PUBLIC, context_app, context_worker;

-- Recover lineage for source proposals created before this migration was installed.
INSERT INTO app.source_record_lineage(organization_id, project_id, source_id, record_id)
SELECT r.organization_id, r.project_id, s.id, r.id
FROM app.receipts receipt
JOIN app.records r ON r.id=CASE
  WHEN receipt.result->>'id' ~ '^[0-9a-f-]{36}$' THEN (receipt.result->>'id')::uuid
  ELSE NULL
END
JOIN app.source_registry s ON s.organization_id=r.organization_id
  AND s.project_id=r.project_id AND s.source_type='gitlab_project'
WHERE receipt.operation='propose_source'
  AND EXISTS (
    SELECT 1 FROM app.record_versions v
    WHERE v.organization_id=r.organization_id AND v.project_id=r.project_id
      AND v.record_id=r.id
      AND v.content LIKE 'GitLab source candidate.%'
      AND position(E'Source: ' || s.source_ref || E'\nCommit: ' IN v.content)>0
  )
ON CONFLICT (source_id, record_id) DO NOTHING;

CREATE FUNCTION app.link_source_record(requested_source uuid, requested_record uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  inserted_rows integer;
BEGIN
  IF NOT app.live_session('context:publish') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  INSERT INTO app.source_record_lineage(organization_id, project_id, source_id, record_id)
  SELECT app.active_org(), app.active_project(), s.id, r.id
  FROM app.source_registry s
  JOIN app.records r ON r.id=requested_record
    AND r.organization_id=s.organization_id AND r.project_id=s.project_id
    AND r.state='proposed' AND r.audience='project'
  WHERE s.id=requested_source AND s.organization_id=app.active_org()
    AND s.project_id=app.active_project() AND s.source_type='gitlab_project'
    AND s.state='registered'
    AND EXISTS (
      SELECT 1 FROM app.receipts receipt
      WHERE receipt.organization_id=app.active_org()
        AND receipt.project_id=app.active_project()
        AND receipt.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
        AND receipt.operation='propose_source'
        AND receipt.result->>'id'=requested_record::text
    )
  ON CONFLICT (source_id, record_id) DO NOTHING;
  GET DIAGNOSTICS inserted_rows = ROW_COUNT;
  IF inserted_rows=1 OR EXISTS (
    SELECT 1 FROM app.source_record_lineage l
    WHERE l.source_id=requested_source AND l.record_id=requested_record
      AND l.organization_id=app.active_org() AND l.project_id=app.active_project()
  ) THEN
    RETURN true;
  END IF;
  RAISE EXCEPTION 'source record link denied';
END;
$$;
REVOKE ALL ON FUNCTION app.link_source_record(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.link_source_record(uuid, uuid) TO context_app;

CREATE FUNCTION app.revoke_source_context() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  affected record;
  destination uuid;
  next_revision bigint;
  revoked_version integer;
  redacted_content constant text := 'Source access was disabled; derived content was removed.';
BEGIN
  IF OLD.state='disabled' OR NEW.state<>'disabled' THEN
    RETURN NEW;
  END IF;

  -- Lock the provider and all consumers in a stable order before emitting invalidations.
  PERFORM p.id FROM app.projects p
  WHERE p.id=NEW.project_id OR p.id IN (
    SELECT d.consumer_project_id FROM app.dependencies d
    WHERE d.organization_id=NEW.organization_id AND d.provider_project_id=NEW.project_id
  )
  ORDER BY p.id FOR UPDATE;

  FOR affected IN
    SELECT r.id, r.organization_id, r.project_id, r.kind, r.current_version, r.created_by
    FROM app.records r JOIN app.source_record_lineage l
      ON l.organization_id=r.organization_id AND l.project_id=r.project_id AND l.record_id=r.id
    WHERE l.source_id=NEW.id
      AND EXISTS (
        SELECT 1 FROM app.record_versions v
        WHERE v.organization_id=r.organization_id AND v.project_id=r.project_id
          AND v.record_id=r.id AND v.content IS DISTINCT FROM redacted_content
      )
    ORDER BY r.id FOR UPDATE OF r
  LOOP
    revoked_version := affected.current_version + 1;

    -- Source-derived content is deleted from every version so historical reads and search
    -- cannot continue exposing data after source access has been withdrawn.
    UPDATE app.record_versions SET
      title='Revoked source-derived context', content=redacted_content,
      paths='{}', state='revoked'
    WHERE organization_id=affected.organization_id
      AND project_id=affected.project_id AND record_id=affected.id;

    UPDATE app.records SET current_version=revoked_version, state='revoked', audience='project'
    WHERE id=affected.id;

    INSERT INTO app.record_versions(
      organization_id, project_id, record_id, version, title, content, paths, state, created_by
    ) VALUES (
      affected.organization_id, affected.project_id, affected.id, revoked_version,
      'Revoked source-derived context', redacted_content, '{}', 'revoked', affected.created_by
    );

    FOR destination IN
      SELECT p.id FROM app.projects p
      WHERE p.id=affected.project_id OR p.id IN (
        SELECT d.consumer_project_id FROM app.dependencies d
        WHERE d.organization_id=affected.organization_id
          AND d.provider_project_id=affected.project_id
      )
      ORDER BY p.id
    LOOP
      UPDATE app.projects SET revision=revision+1 WHERE id=destination
      RETURNING revision INTO next_revision;
      INSERT INTO app.changes(
        organization_id, project_id, revision, record_id, version, event_kind
      ) VALUES (
        affected.organization_id, destination, next_revision, affected.id, revoked_version,
        CASE WHEN destination=affected.project_id THEN 'revoked' ELSE 'invalidate' END
      );
    END LOOP;
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.revoke_source_context() FROM PUBLIC;

CREATE FUNCTION app.clear_disabled_source_credentials() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.state IS DISTINCT FROM NEW.state AND NEW.state='disabled' THEN
    NEW.webhook_secret_ciphertext := NULL;
    NEW.webhook_secret_nonce := NULL;
    NEW.webhook_secret_tag := NULL;
    NEW.provider_credential_ciphertext := NULL;
    NEW.provider_credential_nonce := NULL;
    NEW.provider_credential_tag := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.clear_disabled_source_credentials() FROM PUBLIC;

CREATE TRIGGER source_disable_clears_credentials
BEFORE UPDATE OF state ON app.source_registry
FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state='disabled')
EXECUTE FUNCTION app.clear_disabled_source_credentials();

CREATE TRIGGER source_disable_revokes_derived_context
AFTER UPDATE OF state ON app.source_registry
FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state='disabled')
EXECUTE FUNCTION app.revoke_source_context();
