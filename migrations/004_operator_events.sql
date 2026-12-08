CREATE TABLE app.operator_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES app.organizations(id),
  project_id uuid,
  subject_id uuid,
  target_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN (
    'organization.create','project.create','subject.create','membership.set','membership.remove',
    'dependency.add','dependency.remove','project.sharing.set','session.create','session.revoke'
  )),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details)='object'),
  actor_db_role text NOT NULL DEFAULT session_user,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id,project_id) REFERENCES app.projects(organization_id,id),
  FOREIGN KEY (organization_id,subject_id) REFERENCES app.subjects(organization_id,id)
);
REVOKE ALL ON app.operator_events FROM PUBLIC, context_app;
