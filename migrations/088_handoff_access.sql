-- Temporary project access belongs to the recipient, never the agent or device.
-- No project membership is created. Permanent grants retain their own lifecycle.
CREATE TABLE app.handoff_access (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,
 project_id uuid NOT NULL,subject_id uuid NOT NULL,sender_id uuid NOT NULL,
 handoff_id uuid NOT NULL UNIQUE,route_id uuid NOT NULL REFERENCES app.direct_handoff_routes(id),
 access text NOT NULL CHECK(access IN ('reader','contributor','maintainer','blocked')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),expires_at timestamptz NOT NULL,
 decided_by text,decided_at timestamptz,
 UNIQUE(project_id,subject_id),
 FOREIGN KEY(organization_id,project_id) REFERENCES app.projects(organization_id,id),
 FOREIGN KEY(organization_id,subject_id) REFERENCES app.subjects(organization_id,id),
 FOREIGN KEY(organization_id,sender_id) REFERENCES app.subjects(organization_id,id)
);
CREATE INDEX handoff_access_recipient ON app.handoff_access(organization_id,subject_id);
CREATE TABLE app.handoff_access_events (
 grant_id uuid NOT NULL REFERENCES app.handoff_access(id),
 handoff_id uuid NOT NULL,
 access text NOT NULL,expires_at timestamptz NOT NULL,
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),operator_role text
);
REVOKE ALL ON app.handoff_access,app.handoff_access_events FROM PUBLIC,context_app,context_control,context_worker;

CREATE FUNCTION app.audit_handoff_access() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 INSERT INTO app.handoff_access_events(grant_id,handoff_id,access,expires_at,operator_role)
 VALUES(NEW.id,NEW.handoff_id,NEW.access,NEW.expires_at,NEW.decided_by);
 UPDATE app.projects SET auth_epoch=auth_epoch+1 WHERE id=NEW.project_id;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION app.audit_handoff_access() FROM PUBLIC;
CREATE TRIGGER handoff_access_audit AFTER INSERT OR UPDATE ON app.handoff_access
 FOR EACH ROW EXECUTE FUNCTION app.audit_handoff_access();

-- Invoked only inside a successful delivery transaction. The actor, recipient
-- and organization are derived from the delivered row, never supplied by a client.
CREATE FUNCTION app.grant_handoff_access(handoff uuid,project uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route app.direct_handoff_routes; sent timestamptz;
BEGIN
 SELECT r.* INTO route FROM app.direct_handoffs h JOIN app.direct_handoff_routes r ON r.id=h.route_id
 JOIN app.projects p ON p.organization_id=r.organization_id AND p.id=project
 JOIN app.memberships m ON m.organization_id=p.organization_id AND m.project_id=p.id AND m.subject_id=r.sender_id
 WHERE h.id=handoff AND NOT r.disabled AND (r.default_coordination OR r.source_project_id=p.id)
 AND m.role IN ('contributor','maintainer') AND app.workspace_access(p.id,r.sender_id)
 AND app.project_recovery_ready(p.id) AND p.workspace_decision IS DISTINCT FROM 'decline'
 AND 2=(SELECT count(*) FROM app.organization_memberships om JOIN app.subjects u
  ON u.organization_id=om.organization_id AND u.id=om.subject_id
  WHERE om.organization_id=r.organization_id AND om.subject_id IN (r.sender_id,r.recipient_id)
    AND NOT om.disabled AND NOT u.disabled);
 IF NOT FOUND THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM app.memberships m WHERE m.project_id=project AND m.subject_id=route.recipient_id)
 THEN RETURN true; END IF;
 IF EXISTS(SELECT 1 FROM app.workspace_participants w WHERE w.project_id=project AND w.subject_id=route.recipient_id)
 THEN RETURN false; END IF;
 SELECT created_at INTO sent FROM app.direct_handoffs WHERE id=handoff;
 IF sent+interval '720 hours'<=clock_timestamp() THEN RETURN false; END IF;
 INSERT INTO app.handoff_access AS g(organization_id,project_id,subject_id,sender_id,handoff_id,route_id,access,created_at,expires_at)
 VALUES(route.organization_id,project,route.recipient_id,route.sender_id,handoff,route.id,'reader',sent,sent+interval '720 hours')
 ON CONFLICT(project_id,subject_id) DO UPDATE SET
  sender_id=excluded.sender_id,handoff_id=excluded.handoff_id,route_id=excluded.route_id,created_at=excluded.created_at,expires_at=excluded.expires_at
 WHERE g.access='reader' AND g.decided_at IS NULL AND g.handoff_id<>excluded.handoff_id
 AND (g.expires_at<=excluded.created_at OR EXISTS(
   SELECT 1 FROM app.direct_handoff_routes old WHERE old.id=g.route_id AND old.disabled));
 RETURN EXISTS(SELECT 1 FROM app.handoff_access a WHERE a.project_id=project AND a.subject_id=route.recipient_id
   AND a.access<>'blocked' AND a.expires_at>clock_timestamp());
END; $$;
REVOKE ALL ON FUNCTION app.grant_handoff_access(uuid,uuid) FROM PUBLIC;

-- The source must remain authorized on every read. A temporary reader cannot
-- relay their grant, explore neighbors, or inherit source-provider permissions.
CREATE FUNCTION app.handoff_role(project uuid,person uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT a.access FROM app.handoff_access a
 JOIN app.direct_handoff_routes r ON r.id=a.route_id AND NOT r.disabled
 JOIN app.memberships m ON m.project_id=a.project_id AND m.subject_id=a.sender_id
 JOIN app.projects p ON p.id=a.project_id AND p.organization_id=a.organization_id
 WHERE a.project_id=project AND a.subject_id=person AND a.access<>'blocked'
 AND a.expires_at>statement_timestamp() AND m.role IN ('contributor','maintainer')
 AND p.workspace_decision IS DISTINCT FROM 'decline' AND app.project_recovery_ready(project)
 AND app.workspace_access(project,a.sender_id)
 AND 2=(SELECT count(*) FROM app.organization_memberships om JOIN app.subjects u
 ON u.organization_id=om.organization_id AND u.id=om.subject_id
 WHERE om.organization_id=a.organization_id AND om.subject_id IN (a.sender_id,person)
 AND NOT om.disabled AND NOT u.disabled)
 AND NOT EXISTS(SELECT 1 FROM app.workspace_participants w WHERE w.project_id=project AND w.subject_id=person);
$$;
REVOKE ALL ON FUNCTION app.handoff_role(uuid,uuid) FROM PUBLIC;

CREATE FUNCTION app.control_handoff_access() RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',a.id,'project_id',a.project_id,'subject_id',a.subject_id,
 'sender_id',a.sender_id,'created_at',a.created_at,'expires_at',a.expires_at,'access',a.access,
 'status',CASE WHEN a.access='blocked' THEN 'blocked' WHEN a.expires_at<=statement_timestamp() THEN 'expired'
 WHEN app.handoff_role(a.project_id,a.subject_id) IS NULL THEN 'blocked' ELSE 'active' END)
 FROM app.handoff_access a WHERE a.organization_id=app.control_organization()
 AND NOT EXISTS(SELECT 1 FROM app.memberships m WHERE m.project_id=a.project_id AND m.subject_id=a.subject_id)
 ORDER BY coalesce(a.decided_at,a.created_at) DESC,a.id;
$$;
CREATE FUNCTION app.control_set_handoff_access(requested uuid,level text,days integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization();
BEGIN
 IF level IS NULL OR level NOT IN ('reader','contributor','maintainer','blocked')
 OR (level='blocked' AND days IS NOT NULL) OR (level<>'blocked' AND (days IS NULL OR days NOT BETWEEN 1 AND 30))
 THEN RETURN false; END IF;
 UPDATE app.handoff_access a SET access=level,decided_by=session_user,decided_at=clock_timestamp(),
 expires_at=CASE WHEN level='blocked' THEN clock_timestamp() ELSE clock_timestamp()+interval '24 hours'*days END
 WHERE a.organization_id=org AND a.id=requested
 AND NOT EXISTS(SELECT 1 FROM app.memberships m WHERE m.project_id=a.project_id AND m.subject_id=a.subject_id);
 RETURN FOUND;
END; $$;
REVOKE ALL ON FUNCTION app.control_handoff_access(),app.control_set_handoff_access(uuid,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.control_handoff_access(),app.control_set_handoff_access(uuid,text,integer) TO context_control;

CREATE FUNCTION app.health_ready_088() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_087() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='088_handoff_access');
$$;
REVOKE ALL ON FUNCTION app.health_ready_088() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_088() TO context_app;

CREATE FUNCTION app.effective_project_role(project uuid,person uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT coalesce((SELECT m.role FROM app.memberships m WHERE m.project_id=project AND m.subject_id=person
   AND app.workspace_access(project,person)),app.handoff_role(project,person));
$$;
REVOKE ALL ON FUNCTION app.effective_project_role(uuid,uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.organization_projects(requested_credential uuid,after_id uuid DEFAULT NULL,result_limit integer DEFAULT 20,exact_name text DEFAULT NULL)
RETURNS TABLE(id uuid,name text)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT p.id,p.name FROM app.organization_credentials c
 JOIN app.projects p ON p.organization_id=c.organization_id
 WHERE c.id=requested_credential AND app.organization_credential_live(c.id,'context:read')
 AND app.effective_project_role(p.id,c.subject_id) IS NOT NULL AND app.project_recovery_ready(p.id)
 AND (after_id IS NULL OR p.id>after_id) AND (exact_name IS NULL OR lower(p.name)=lower(exact_name))
 ORDER BY p.id LIMIT least(greatest(result_limit,1),51);
$$;

CREATE OR REPLACE FUNCTION app.bind_organization_project(requested_credential uuid,requested_project uuid,requested_host text DEFAULT NULL)
RETURNS TABLE(organization_id uuid,project_id uuid,subject_id uuid,session_id uuid,scopes text[],source_publisher boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_column
DECLARE c app.organization_credentials;existing app.sessions;bound_project uuid;
BEGIN
 SELECT x.* INTO c FROM app.organization_credentials x
 WHERE x.id=requested_credential AND app.organization_credential_live(x.id,'context:read');
 IF NOT FOUND OR NOT app.project_recovery_ready(requested_project)
 OR NOT EXISTS(SELECT 1 FROM app.projects p WHERE p.id=requested_project AND p.organization_id=c.organization_id)
 OR app.effective_project_role(requested_project,c.subject_id) IS NULL THEN RETURN; END IF;
 IF NOT EXISTS(SELECT 1 FROM app.memberships m WHERE m.project_id=requested_project AND m.subject_id=c.subject_id) THEN
  c.scopes:=ARRAY(SELECT scope FROM unnest(c.scopes) scope
   WHERE scope='context:read' OR (scope IN ('context:publish','work:write') AND app.handoff_role(requested_project,c.subject_id) IN ('contributor','maintainer'))
   OR (scope='context:review' AND app.handoff_role(requested_project,c.subject_id)='maintainer'));
 END IF;
 IF requested_host IS NOT NULL THEN
  IF length(requested_host)<>64 THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(requested_credential::text,63));
  SELECT b.project_id INTO bound_project FROM app.organization_host_bindings b
  WHERE b.credential_id=requested_credential AND b.host_key=requested_host;
  IF FOUND AND bound_project<>requested_project THEN
   RAISE EXCEPTION 'fresh host session required' USING ERRCODE='22023';
  END IF;
  IF bound_project IS NULL THEN
   DELETE FROM app.organization_host_bindings WHERE credential_id=requested_credential
   AND created_at<clock_timestamp()-interval '7 days';
   IF (SELECT count(*) FROM app.organization_host_bindings WHERE credential_id=requested_credential)>=1000
   THEN RAISE EXCEPTION 'host capacity' USING ERRCODE='54000'; END IF;
   INSERT INTO app.organization_host_bindings VALUES(requested_credential,requested_host,requested_project,clock_timestamp());
  END IF;
 END IF;
 INSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at,organization_credential_id)
 VALUES(gen_random_uuid(),c.organization_id,requested_project,c.subject_id,
 md5('org-child:'||c.id::text||requested_project::text)||md5(gen_random_uuid()::text),c.scopes,c.expires_at,c.id)
 ON CONFLICT(organization_credential_id,project_id) WHERE organization_credential_id IS NOT NULL
 DO UPDATE SET scopes=excluded.scopes,expires_at=excluded.expires_at;
 SELECT s.* INTO existing FROM app.sessions s WHERE s.organization_credential_id=c.id AND s.project_id=requested_project;
 IF existing.revoked_at IS NOT NULL THEN RETURN; END IF;
 RETURN QUERY SELECT c.organization_id,requested_project,c.subject_id,existing.id,c.scopes,false;
END; $$;

CREATE OR REPLACE FUNCTION app.live_session(required_scope text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM app.sessions s JOIN app.subjects u ON u.id=s.subject_id
 JOIN LATERAL (SELECT app.effective_project_role(s.project_id,s.subject_id) AS role) m ON m.role IS NOT NULL
 WHERE s.id=nullif(current_setting('app.session_id',true),'')::uuid
 AND s.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid
 AND s.project_id=app.active_project() AND s.organization_id=app.active_org()
 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND NOT u.disabled
 AND (EXISTS(SELECT 1 FROM app.memberships permanent WHERE permanent.project_id=s.project_id AND permanent.subject_id=s.subject_id)
 OR (s.organization_credential_id IS NOT NULL AND required_scope IN ('context:read','context:publish','work:write','context:review')))
 AND app.project_recovery_ready(s.project_id) AND required_scope=ANY(s.scopes)
 AND (s.organization_credential_id IS NULL OR app.organization_credential_live(s.organization_credential_id,required_scope))
 AND (s.oidc_identity_hash IS NULL OR EXISTS(SELECT 1 FROM app.external_identities e
 WHERE e.organization_id=s.organization_id AND e.subject_id=s.subject_id
 AND e.issuer=s.oidc_issuer AND e.identity_hash=s.oidc_identity_hash))
 AND (required_scope<>'context:review' OR m.role='maintainer')
 AND (required_scope NOT IN ('context:publish','work:write') OR m.role IN ('contributor','maintainer')));
$$;


-- Temporary access ends at this project. Source access and dependency sharing
-- require an independent permanent membership, even with an elevated role.
CREATE FUNCTION app.member_can_read_project(
  owner_project uuid,
  record_audience text,
  record_state text,
  record_kind text,
  reusable_requested boolean,
  is_restricted boolean,
  requested_record uuid
) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE WHEN is_restricted THEN
    owner_project=app.active_project()
    AND app.live_session('context:read')
    AND app.live_session('context:read_restricted')
  ELSE
    app.live_session('context:read')
    AND (
      owner_project=app.active_project() OR (
        app.authorized_exploration_project(owner_project) AND record_state='accepted'
      ) OR (
        record_audience='consumers' AND record_state='accepted' AND EXISTS (
          SELECT 1 FROM app.dependencies d JOIN app.projects p ON p.id=d.provider_project_id
          WHERE d.organization_id=app.active_org() AND d.consumer_project_id=app.active_project()
            AND d.provider_project_id=owner_project AND (
              (record_kind IN ('api_contract','component_contract') AND (
                p.share_contracts OR (
                  p.share_agent_contracts AND reusable_requested
                  AND NOT EXISTS (
                    SELECT 1 FROM app.source_record_lineage l
                    WHERE l.organization_id=app.active_org() AND l.project_id=owner_project
                      AND l.record_id=requested_record
                  )
                )
              ))
              OR (record_kind IN ('decision','convention') AND reusable_requested
                AND p.share_reusable_context)
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM app.context_change_fanout_outbox o
          WHERE o.organization_id=app.active_org() AND o.project_id=owner_project
            AND (o.last_consumer_project_id IS NULL
              OR app.active_project()>o.last_consumer_project_id)
        )
      )
    )
  END;
$$;

REVOKE ALL ON FUNCTION app.member_can_read_project(uuid,text,text,text,boolean,boolean,uuid) FROM PUBLIC,context_app;
CREATE OR REPLACE FUNCTION app.can_read_project(owner_project uuid,record_audience text,record_state text,record_kind text,
 reusable_requested boolean,is_restricted boolean,requested_record uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT NOT EXISTS(SELECT 1 FROM app.projects p WHERE p.id=owner_project AND p.workspace_decision='decline')
 AND CASE WHEN EXISTS(SELECT 1 FROM app.memberships m WHERE m.project_id=app.active_project()
 AND m.subject_id=nullif(current_setting('app.subject_id',true),'')::uuid)
 THEN app.member_can_read_project(owner_project,record_audience,record_state,record_kind,reusable_requested,is_restricted,requested_record)
 ELSE owner_project=app.active_project() AND NOT is_restricted AND app.live_session('context:read')
 AND record_state IN ('proposed','accepted') AND NOT EXISTS(
  SELECT 1 FROM app.source_record_lineage l WHERE l.record_id=requested_record) END;
$$;
REVOKE ALL ON FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_read_project(uuid,text,text,text,boolean,boolean,uuid) TO context_app;

-- A direct operator removal must not revive a previous temporary grant.
CREATE FUNCTION app.close_handoff_access() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 UPDATE app.handoff_access SET access='blocked',expires_at=clock_timestamp(),decided_by=session_user,decided_at=clock_timestamp()
 WHERE project_id=OLD.project_id AND subject_id=OLD.subject_id;
 RETURN OLD;
END; $$;
REVOKE ALL ON FUNCTION app.close_handoff_access() FROM PUBLIC;
CREATE TRIGGER close_handoff_access AFTER DELETE ON app.memberships
 FOR EACH ROW EXECUTE FUNCTION app.close_handoff_access();

ALTER FUNCTION app.request_workspace(uuid,text) RENAME TO request_workspace_membership;
REVOKE ALL ON FUNCTION app.request_workspace_membership(uuid,text) FROM PUBLIC,context_app;
CREATE FUNCTION app.request_workspace(credential uuid,remote text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM app.organization_credentials c JOIN app.projects p ON p.organization_id=c.organization_id
 JOIN app.handoff_access g ON g.project_id=p.id AND g.subject_id=c.subject_id
 WHERE c.id=credential AND p.workspace_repository=remote AND g.decided_at IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM app.memberships m WHERE m.project_id=g.project_id AND m.subject_id=c.subject_id))
 THEN RETURN NULL; END IF;
 RETURN app.request_workspace_membership(credential,remote);
END; $$;
REVOKE ALL ON FUNCTION app.request_workspace(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.request_workspace(uuid,text) TO context_app;
