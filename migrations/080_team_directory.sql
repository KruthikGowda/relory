-- Organizational assignments are informational. Delivery still requires
-- explicitly approved standing routes in app.handoff_team_routes.
ALTER TABLE app.handoff_teams ADD UNIQUE (organization_id,id);
CREATE TABLE app.handoff_team_members (
 organization_id uuid NOT NULL,
 team_id uuid NOT NULL,
 subject_id uuid NOT NULL,
 assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(team_id,subject_id),
 FOREIGN KEY(organization_id,team_id) REFERENCES app.handoff_teams(organization_id,id) ON DELETE CASCADE,
 FOREIGN KEY(organization_id,subject_id) REFERENCES app.organization_memberships(organization_id,subject_id) ON DELETE CASCADE
);
REVOKE ALL ON app.handoff_team_members FROM PUBLIC,context_app,context_worker,context_control;

CREATE FUNCTION app.assign_handoff_team_member(team uuid,person uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid;
BEGIN
 SELECT t.organization_id INTO org FROM app.handoff_teams t
 WHERE t.id=team AND EXISTS (
  SELECT 1 FROM app.organization_credentials c
  WHERE c.organization_id=t.organization_id AND c.subject_id=person
  AND app.organization_credential_live(c.id,'context:read')
 );
 IF org IS NULL THEN RETURN false; END IF;
 INSERT INTO app.handoff_team_members(organization_id,team_id,subject_id)
 VALUES(org,team,person) ON CONFLICT DO NOTHING;
 RETURN true;
END; $$;
REVOKE ALL ON FUNCTION app.assign_handoff_team_member(uuid,uuid) FROM PUBLIC,context_app,context_worker,context_control;
