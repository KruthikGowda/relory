CREATE SCHEMA app;
REVOKE ALL ON SCHEMA app FROM PUBLIC;
GRANT USAGE ON SCHEMA app TO context_app;

CREATE TABLE app.organizations (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE app.projects (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES app.organizations,
  name text NOT NULL, share_contracts boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 0, auth_epoch bigint NOT NULL DEFAULT 1,
  UNIQUE (organization_id, id)
);
CREATE TABLE app.subjects (id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES app.organizations, disabled boolean NOT NULL DEFAULT false, UNIQUE (organization_id,id));
CREATE TABLE app.memberships (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, subject_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('reader','contributor','maintainer')),
  PRIMARY KEY (project_id,subject_id),
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id),
  FOREIGN KEY (organization_id,subject_id) REFERENCES app.subjects(organization_id,id)
);
CREATE TABLE app.sessions (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL, project_id uuid NOT NULL, subject_id uuid NOT NULL,
  token_hash text UNIQUE NOT NULL CHECK (length(token_hash)=64),
  scopes text[] NOT NULL, expires_at timestamptz NOT NULL, revoked_at timestamptz,
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id),
  FOREIGN KEY (organization_id,subject_id) REFERENCES app.subjects(organization_id,id)
);
CREATE TABLE app.dependencies (
  organization_id uuid NOT NULL, consumer_project_id uuid NOT NULL, provider_project_id uuid NOT NULL,
  PRIMARY KEY (consumer_project_id,provider_project_id), CHECK (consumer_project_id<>provider_project_id),
  FOREIGN KEY (organization_id,consumer_project_id) REFERENCES app.projects(organization_id,id),
  FOREIGN KEY (organization_id,provider_project_id) REFERENCES app.projects(organization_id,id)
);

-- This narrowly scoped function is the only application access to credential hashes.
CREATE FUNCTION app.authenticate_token(digest text) RETURNS TABLE (
  organization_id uuid, project_id uuid, subject_id uuid, session_id uuid, scopes text[]
) LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT s.organization_id,s.project_id,s.subject_id,s.id,s.scopes
  FROM app.sessions s JOIN app.subjects u ON u.id=s.subject_id
  JOIN app.memberships m ON m.project_id=s.project_id AND m.subject_id=s.subject_id
  WHERE s.token_hash=digest AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND NOT u.disabled;
$$;

CREATE FUNCTION app.active_project() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.project_id',true),'')::uuid;
$$;
CREATE FUNCTION app.active_org() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.organization_id',true),'')::uuid;
$$;
CREATE FUNCTION app.live_session(required_scope text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.sessions s JOIN app.subjects u ON u.id=s.subject_id
    JOIN app.memberships m ON m.project_id=s.project_id AND m.subject_id=s.subject_id
    WHERE s.id=nullif(current_setting('app.session_id',true),'')::uuid
      AND s.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
      AND s.project_id=app.active_project() AND s.organization_id=app.active_org()
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND NOT u.disabled
      AND required_scope=ANY(s.scopes)
      AND (required_scope<>'context:review' OR m.role='maintainer')
      AND (required_scope NOT IN ('context:publish','work:write') OR m.role IN ('contributor','maintainer'))
  );
$$;
CREATE FUNCTION app.can_read_project(owner_project uuid, audience text, state text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT app.live_session('context:read') AND (
    owner_project=app.active_project() OR (
      audience='consumers' AND state='accepted' AND EXISTS (
        SELECT 1 FROM app.dependencies d JOIN app.projects p ON p.id=d.provider_project_id
        WHERE d.organization_id=app.active_org() AND d.consumer_project_id=app.active_project()
          AND d.provider_project_id=owner_project AND p.share_contracts
      )
    )
  );
$$;
CREATE FUNCTION app.feed_epoch() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT md5(COALESCE(string_agg(p.id::text || ':' || p.auth_epoch::text || ':' || p.share_contracts::text,',' ORDER BY p.id),''))
  FROM app.projects p WHERE p.id=app.active_project() OR p.id IN (
    SELECT d.provider_project_id FROM app.dependencies d
    WHERE d.organization_id=app.active_org() AND d.consumer_project_id=app.active_project()
  );
$$;
CREATE FUNCTION app.project_revision() RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT revision FROM app.projects WHERE id=app.active_project() AND organization_id=app.active_org() AND app.live_session('context:read');
$$;

CREATE TABLE app.records (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('decision','convention','api_contract','component_contract','database_change','observation','handoff')),
  current_version integer NOT NULL CHECK (current_version>0),
  state text NOT NULL CHECK (state IN ('proposed','accepted','revoked','superseded')),
  audience text NOT NULL CHECK (audience IN ('project','consumers')),
  expires_at timestamptz NOT NULL, created_by uuid NOT NULL,
  UNIQUE (organization_id,project_id,id),
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id)
);
CREATE TABLE app.record_versions (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, record_id uuid NOT NULL,
  version integer NOT NULL, title text NOT NULL CHECK (octet_length(title)<=640),
  content text NOT NULL CHECK (octet_length(content)<=32000), paths text[] NOT NULL,
  state text NOT NULL, created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english',title || ' ' || content)) STORED,
  PRIMARY KEY (record_id,version),
  FOREIGN KEY (organization_id,project_id,record_id) REFERENCES app.records(organization_id,project_id,id)
);
CREATE INDEX record_search ON app.record_versions USING gin(search_vector);
CREATE TABLE app.changes (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, revision bigint NOT NULL,
  record_id uuid NOT NULL REFERENCES app.records, version integer NOT NULL, event_kind text NOT NULL,
  PRIMARY KEY (project_id,revision),
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id)
);
CREATE TABLE app.receipts (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, subject_id uuid NOT NULL,
  operation text NOT NULL, idempotency_key text NOT NULL, request_hash text NOT NULL,
  result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (project_id,subject_id,operation,idempotency_key)
);
CREATE TABLE app.feed_cursors (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, session_id uuid NOT NULL,
  handle_hash text PRIMARY KEY, revision bigint NOT NULL, epoch text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours'
);
CREATE TABLE app.work_leases (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, id uuid PRIMARY KEY, session_id uuid NOT NULL,
  summary text NOT NULL, paths text[] NOT NULL, version integer NOT NULL DEFAULT 1,
  expires_at timestamptz NOT NULL, finished_at timestamptz,
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id)
);
CREATE TABLE app.audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL, project_id uuid NOT NULL, subject_id uuid NOT NULL,
  session_id uuid NOT NULL, operation text NOT NULL, target_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE app.records ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.records FORCE ROW LEVEL SECURITY;
CREATE POLICY record_read ON app.records FOR SELECT USING (
  organization_id=app.active_org() AND expires_at>clock_timestamp()
  AND app.can_read_project(project_id,audience,state)
);
CREATE POLICY record_insert ON app.records FOR INSERT WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project() AND app.live_session('context:publish')
  AND state='proposed' AND audience='project'
);
CREATE POLICY record_update ON app.records FOR UPDATE USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND (app.live_session('context:publish') OR app.live_session('context:review'))
) WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND ((state='proposed' AND audience='project' AND app.live_session('context:publish')) OR app.live_session('context:review'))
);
ALTER TABLE app.record_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.record_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY version_read ON app.record_versions FOR SELECT USING (
  organization_id=app.active_org() AND EXISTS (
    SELECT 1 FROM app.records r WHERE r.id=record_id
    AND (project_id=app.active_project() OR r.current_version=version)
  )
);
CREATE POLICY version_insert ON app.record_versions FOR INSERT WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND (app.live_session('context:publish') OR app.live_session('context:review'))
);

-- Authorization relations stay private. Small security-definer functions expose only boolean decisions.
CREATE FUNCTION app.emit_change(target_record uuid, target_version integer, event_kind text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r app.records; dest uuid; rev bigint; own_rev bigint;
BEGIN
  SELECT * INTO r FROM app.records WHERE id=target_record;
  IF NOT FOUND OR r.current_version<>target_version OR event_kind NOT IN ('proposed','updated','accepted','revoked')
    OR r.project_id<>app.active_project() OR r.organization_id<>app.active_org()
    OR NOT (app.live_session('context:publish') OR app.live_session('context:review')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  -- Sorted project locks prevent opposite dependency fanout deadlocks.
  FOR dest IN SELECT p.id FROM app.projects p WHERE p.id=r.project_id OR (
    r.kind IN ('api_contract','component_contract') AND p.id IN (
      SELECT d.consumer_project_id FROM app.dependencies d WHERE d.provider_project_id=r.project_id
    )
  ) ORDER BY p.id LOOP
    UPDATE app.projects SET revision=revision+1 WHERE id=dest RETURNING revision INTO rev;
    INSERT INTO app.changes VALUES (r.organization_id,dest,rev,r.id,target_version,event_kind);
    IF dest=r.project_id THEN own_rev:=rev; END IF;
  END LOOP;
  RETURN own_rev;
END;
$$;

ALTER TABLE app.changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.changes FORCE ROW LEVEL SECURITY;
CREATE POLICY changes_read ON app.changes FOR SELECT USING (
  organization_id=app.active_org() AND project_id=app.active_project() AND app.live_session('context:read')
);
CREATE POLICY changes_insert ON app.changes FOR INSERT WITH CHECK (
  organization_id=app.active_org() AND (app.live_session('context:publish') OR app.live_session('context:review'))
);
ALTER TABLE app.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY receipt_access ON app.receipts USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND subject_id=nullif(current_setting('app.subject_id',true),'')::uuid AND app.live_session('context:publish')
) WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND subject_id=nullif(current_setting('app.subject_id',true),'')::uuid AND app.live_session('context:publish')
);
ALTER TABLE app.feed_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.feed_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY cursor_access ON app.feed_cursors USING (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND session_id=nullif(current_setting('app.session_id',true),'')::uuid AND app.live_session('context:read')
) WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND session_id=nullif(current_setting('app.session_id',true),'')::uuid AND app.live_session('context:read')
);
ALTER TABLE app.work_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.work_leases FORCE ROW LEVEL SECURITY;
CREATE POLICY work_read ON app.work_leases FOR SELECT USING (
  organization_id=app.active_org() AND project_id=app.active_project() AND app.live_session('context:read')
);
CREATE POLICY work_insert ON app.work_leases FOR INSERT WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project() AND app.live_session('work:write')
  AND session_id=nullif(current_setting('app.session_id',true),'')::uuid
);
CREATE POLICY work_update ON app.work_leases FOR UPDATE USING (
  organization_id=app.active_org() AND project_id=app.active_project() AND app.live_session('work:write')
  AND session_id=nullif(current_setting('app.session_id',true),'')::uuid
);
ALTER TABLE app.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_insert ON app.audit_events FOR INSERT WITH CHECK (
  organization_id=app.active_org() AND project_id=app.active_project()
  AND session_id=nullif(current_setting('app.session_id',true),'')::uuid
  AND subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
  AND (app.live_session('context:publish') OR app.live_session('context:review') OR app.live_session('work:write'))
);

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO context_app;
GRANT SELECT,INSERT,UPDATE ON app.records TO context_app;
GRANT SELECT,INSERT ON app.record_versions,app.audit_events TO context_app;
GRANT SELECT,INSERT,UPDATE ON app.receipts TO context_app;
GRANT SELECT,INSERT,DELETE ON app.feed_cursors TO context_app;
GRANT SELECT,INSERT,UPDATE ON app.work_leases TO context_app;
GRANT SELECT ON app.changes TO context_app;
GRANT USAGE ON SEQUENCE app.audit_events_id_seq TO context_app;
