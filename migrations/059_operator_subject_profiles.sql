-- Operator-only display metadata. This directory labels existing subjects; it
-- never creates memberships, verifies identity, or changes a credential scope.
CREATE TABLE app.operator_subject_profiles (
 organization_id uuid NOT NULL,
 subject_id uuid NOT NULL,
 display_name text NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 120),
 email text CHECK (email IS NULL OR length(email) BETWEEN 3 AND 254),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (organization_id,subject_id),
 FOREIGN KEY (organization_id,subject_id) REFERENCES app.subjects(organization_id,id) ON DELETE CASCADE
);
REVOKE ALL ON app.operator_subject_profiles FROM PUBLIC,context_app,context_worker;
