-- Opt-in is an owner action. No organization is changed by applying this migration.
-- Use a finite date so both PostgreSQL clients and ISO-only vault readers can parse it.
CREATE TABLE app.project_memory_retention (
  organization_id uuid PRIMARY KEY REFERENCES app.organizations(id) ON DELETE CASCADE,
  enabled_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON app.project_memory_retention FROM PUBLIC,context_app,context_control,context_worker;

-- The ordinary expiry follows the latest edit. A state-only review must preserve it.
-- Store it on the row so record deletion also removes the rollback metadata.
ALTER TABLE app.records ADD COLUMN ordinary_expires_at timestamptz,
  ADD CONSTRAINT retention_expiry_shape CHECK (
    ordinary_expires_at IS NULL OR (
      expires_at=timestamptz '9999-12-31 00:00:00+00'
      AND state IN ('proposed','accepted') AND kind<>'handoff'
    )
  );

CREATE FUNCTION app.apply_project_memory_retention() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  retained_until constant timestamptz := timestamptz '9999-12-31 00:00:00+00';
  ordinary timestamptz := NEW.expires_at;
BEGIN
  -- Only this trigger supplies the backup. Ignore any caller-supplied metadata.
  NEW.ordinary_expires_at := NULL;
  IF TG_OP='UPDATE' AND OLD.ordinary_expires_at IS NOT NULL
     AND NEW.expires_at=OLD.expires_at THEN
    ordinary := OLD.ordinary_expires_at;
  END IF;

  IF NEW.kind<>'handoff' AND NEW.state IN ('proposed','accepted')
     AND NEW.expires_at>clock_timestamp()
     AND EXISTS (SELECT 1 FROM app.project_memory_retention m
       WHERE m.organization_id=NEW.organization_id)
     AND NOT EXISTS (SELECT 1 FROM app.deletion_ledger d WHERE d.record_id=NEW.id)
  THEN
    NEW.ordinary_expires_at := ordinary;
    NEW.expires_at := retained_until;
  ELSE
    -- Opt-out, revocation and supersession restore ordinary purge eligibility.
    NEW.expires_at := ordinary;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.apply_project_memory_retention() FROM PUBLIC,context_app,context_control,context_worker;
CREATE TRIGGER apply_project_memory_retention
BEFORE INSERT OR UPDATE ON app.records
FOR EACH ROW EXECUTE FUNCTION app.apply_project_memory_retention();

CREATE FUNCTION app.set_project_memory_retention(target_org uuid, enabled boolean)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  touched uuid[];
  changed_count integer;
BEGIN
  IF enabled IS NULL OR NOT EXISTS (SELECT 1 FROM app.organizations WHERE id=target_org) THEN
    RAISE EXCEPTION 'invalid retention scope' USING ERRCODE='22023';
  END IF;
  -- Serialize policy transitions with record writes. Reads remain available.
  -- The trigger covers writes after the switch, including future projects.
  LOCK TABLE app.records IN SHARE ROW EXCLUSIVE MODE;
  IF enabled THEN
    INSERT INTO app.project_memory_retention(organization_id) VALUES(target_org)
      ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;
    WITH changed AS (
      UPDATE app.records r SET expires_at=r.expires_at
      WHERE r.organization_id=target_org AND r.kind<>'handoff'
        AND r.state IN ('proposed','accepted') AND r.expires_at>clock_timestamp()
        AND r.ordinary_expires_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM app.deletion_ledger d WHERE d.record_id=r.id)
        AND EXISTS (SELECT 1 FROM app.record_versions v
          WHERE v.record_id=r.id AND v.version=r.current_version
            AND (v.valid_until IS NULL OR v.valid_until>clock_timestamp()))
      RETURNING r.project_id,r.ordinary_expires_at
    )
    SELECT count(*)::integer,array_agg(DISTINCT project_id) INTO changed_count,touched
      FROM changed WHERE ordinary_expires_at IS NOT NULL;
  ELSE
    DELETE FROM app.project_memory_retention WHERE organization_id=target_org;
    IF NOT FOUND THEN RETURN 0; END IF;
    WITH changed AS (
      UPDATE app.records r SET expires_at=r.ordinary_expires_at
      WHERE r.organization_id=target_org AND r.ordinary_expires_at IS NOT NULL
      RETURNING r.project_id
    )
    SELECT count(*)::integer,array_agg(DISTINCT project_id) INTO changed_count,touched FROM changed;
  END IF;
  -- Reset provider and dependent feed cursors without fabricating content revisions.
  UPDATE app.projects SET auth_epoch=auth_epoch+1
    WHERE organization_id=target_org AND id=ANY(touched);
  RETURN changed_count;
END;
$$;
REVOKE ALL ON FUNCTION app.set_project_memory_retention(uuid,boolean)
  FROM PUBLIC,context_app,context_control,context_worker;

CREATE FUNCTION app.health_ready_095() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
  SELECT app.health_ready_093() AND (
    SELECT count(*)=2 FROM public.schema_migrations
      WHERE name IN ('094_workspace_decision_times','095_project_memory_retention')
  );
$$;
REVOKE ALL ON FUNCTION app.health_ready_095() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_095() TO context_app;
