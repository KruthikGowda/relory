ALTER TABLE app.organization_credentials
 ADD COLUMN renew_until timestamptz,
 ADD CONSTRAINT organization_credential_renewal_window
 CHECK (renew_until IS NULL OR renew_until>created_at);
ALTER TABLE app.credential_control_events DROP CONSTRAINT credential_control_events_action_check;
ALTER TABLE app.credential_control_events ADD CONSTRAINT credential_control_events_action_check
 CHECK(action IN ('issue','revoke','renewal_enable'));

-- Enrollment remains operator-only. A live bearer cannot enable its own renewal.
CREATE FUNCTION app.renew_organization_credential(
 current_id uuid, next_id uuid, next_hash text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
 current app.organization_credentials;
 now_at timestamptz;
 expiry timestamptz;
BEGIN
 IF next_id IS NULL OR next_hash IS NULL OR next_hash !~ '^[0-9a-f]{64}$' THEN
  RETURN NULL;
 END IF;
 SELECT * INTO current FROM app.organization_credentials WHERE id=current_id FOR UPDATE;
 now_at:=clock_timestamp();
 IF NOT FOUND OR NOT app.organization_credential_live(current_id,'context:read')
     OR current.renew_until IS NULL OR current.renew_until<=current.expires_at THEN
  RETURN jsonb_build_object('state','unavailable');
 END IF;
 IF current.expires_at>now_at+interval '7 days' THEN
  RETURN jsonb_build_object('state','current');
 END IF;
 expiry:=least(current.renew_until,now_at+least(current.expires_at-current.created_at,interval '30 days'));
 IF expiry<=current.expires_at THEN RETURN jsonb_build_object('state','current');END IF;
 INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,
 expires_at,label,created_at,renew_until)
 VALUES(next_id,current.organization_id,current.subject_id,next_hash,current.scopes,expiry,current.label,now_at,current.renew_until);
 INSERT INTO app.credential_control_events(organization_id,subject_id,credential_id,action,operator_role)
 VALUES(current.organization_id,current.subject_id,next_id,'issue',session_user),
 (current.organization_id,current.subject_id,current_id,'revoke',session_user);
 UPDATE app.organization_credentials SET revoked_at=now_at WHERE id=current_id;
 RETURN jsonb_build_object('state','renewed','expires_at',expiry);
END;
$$;
REVOKE ALL ON FUNCTION app.renew_organization_credential(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.renew_organization_credential(uuid,uuid,text) TO context_app;

CREATE FUNCTION app.health_ready_082() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog AS $$
 SELECT app.health_ready_079()
 AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='082_organization_credential_renewal');
$$;
REVOKE ALL ON FUNCTION app.health_ready_082() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_082() TO context_app;
