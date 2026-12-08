ALTER TABLE app.operator_events DROP CONSTRAINT operator_events_operation_check;
ALTER TABLE app.operator_events ADD CONSTRAINT operator_events_operation_check CHECK (operation IN (
  'organization.create','project.create','subject.create','membership.set','membership.remove',
  'dependency.add','dependency.remove','project.sharing.set','session.create','session.revoke',
  'source.register','source.disable'
));

-- Registry contains identifiers and policy state only. Provider credentials belong in
-- the deployment secret manager and are deliberately not represented in this table.
CREATE TABLE app.source_registry (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('gitlab_project','slack_channel')),
  source_ref text NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 200),
  state text NOT NULL DEFAULT 'registered' CHECK (state IN ('registered','disabled')),
  registered_by text NOT NULL DEFAULT session_user,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (project_id, source_type, source_ref),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES app.projects(organization_id,id)
);
REVOKE ALL ON app.source_registry FROM PUBLIC, context_app;
