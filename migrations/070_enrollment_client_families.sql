ALTER TABLE app.organization_activity_events
  DROP CONSTRAINT organization_activity_events_client_family_check,
  ADD CONSTRAINT organization_activity_events_client_family_check
    CHECK (client_family IN ('claude','codex','pi','gemini','opencode','chatgpt','other','unknown'));
