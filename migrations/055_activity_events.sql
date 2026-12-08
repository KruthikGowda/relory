-- Metadata only. Agents may append events for their own live session, never read them.
CREATE TABLE app.activity_events (
 id uuid PRIMARY KEY,
 organization_id uuid NOT NULL, project_id uuid NOT NULL, subject_id uuid NOT NULL, session_id uuid NOT NULL,
 operation text NOT NULL CHECK (operation ~ '^[a-z_.]{1,64}$'),
 transport text NOT NULL CHECK (transport IN ('rest','mcp')),
 outcome text NOT NULL CHECK (outcome IN ('ok','denied','error')),
 client_family text NOT NULL CHECK (client_family IN ('claude','codex','pi','other','unknown')),
 input_bytes integer NOT NULL CHECK (input_bytes BETWEEN 0 AND 32768),
 output_bytes integer NOT NULL CHECK (output_bytes BETWEEN 0 AND 65536),
 duration_ms integer NOT NULL CHECK (duration_ms BETWEEN 0 AND 3600000),
 records jsonb NOT NULL CHECK (jsonb_typeof(records)='array' AND jsonb_array_length(records)<=100),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id),
 FOREIGN KEY (session_id) REFERENCES app.sessions(id)
);
CREATE INDEX activity_project_time ON app.activity_events(organization_id,project_id,created_at DESC);
CREATE INDEX activity_session_time ON app.activity_events(session_id,created_at DESC);
ALTER TABLE app.activity_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.activity_events FORCE ROW LEVEL SECURITY;
CREATE POLICY activity_insert ON app.activity_events FOR INSERT WITH CHECK (
 organization_id=app.active_org() AND project_id=app.active_project()
 AND subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
 AND session_id=nullif(current_setting('app.session_id',true),'')::uuid
 AND (app.live_session('context:read') OR app.live_session('context:publish') OR app.live_session('work:write'))
);
REVOKE ALL ON app.activity_events FROM PUBLIC,context_app,context_worker;
GRANT INSERT ON app.activity_events TO context_app;
