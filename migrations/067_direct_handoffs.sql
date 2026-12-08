-- The operator authorizes the exact people, projects and shareable request template.
-- Agents can select a template, acknowledgement or result, never attach repository content.
CREATE TABLE app.direct_handoff_routes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES app.organizations(id),
 sender_id uuid NOT NULL,
 recipient_id uuid NOT NULL,
 source_project_id uuid NOT NULL,
 destination_project_id uuid NOT NULL,
 template_name text NOT NULL CHECK (char_length(trim(template_name)) BETWEEN 1 AND 120),
 approved_request text NOT NULL CHECK (octet_length(approved_request) BETWEEN 1 AND 1000),
 disabled boolean NOT NULL DEFAULT false,
 FOREIGN KEY (organization_id,sender_id) REFERENCES app.subjects(organization_id,id),
 FOREIGN KEY (organization_id,recipient_id) REFERENCES app.subjects(organization_id,id),
 FOREIGN KEY (organization_id,source_project_id) REFERENCES app.projects(organization_id,id),
 FOREIGN KEY (organization_id,destination_project_id) REFERENCES app.projects(organization_id,id),
 CHECK (sender_id<>recipient_id AND source_project_id<>destination_project_id)
);
CREATE INDEX direct_handoff_sender ON app.direct_handoff_routes(organization_id,sender_id) WHERE NOT disabled;
CREATE INDEX direct_handoff_recipient ON app.direct_handoff_routes(organization_id,recipient_id) WHERE NOT disabled;

-- Revocation is permanent for a route. Changed content or audience requires a new
-- template ID, so a queued handoff cannot change recipients or request text.
CREATE FUNCTION app.keep_direct_handoff_route_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NOT NEW.disabled OR (to_jsonb(OLD)-'disabled') IS DISTINCT FROM (to_jsonb(NEW)-'disabled')
 THEN RAISE EXCEPTION 'handoff route can only be disabled'; END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION app.keep_direct_handoff_route_immutable() FROM PUBLIC;
CREATE TRIGGER direct_handoff_route_immutable BEFORE UPDATE ON app.direct_handoff_routes
 FOR EACH ROW EXECUTE FUNCTION app.keep_direct_handoff_route_immutable();

CREATE TABLE app.direct_handoffs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 route_id uuid NOT NULL REFERENCES app.direct_handoff_routes(id),
 request_id uuid NOT NULL,
 stage text NOT NULL DEFAULT 'requested' CHECK (stage IN ('requested','acknowledged','blocked','ready','resolved')),
 version integer NOT NULL DEFAULT 1,
 sender_seen integer NOT NULL DEFAULT 1,
 recipient_seen integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(route_id,request_id)
);
CREATE INDEX direct_handoff_route_time ON app.direct_handoffs(route_id,created_at DESC,id DESC);
ALTER TABLE app.direct_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.direct_handoffs FORCE ROW LEVEL SECURITY;
CREATE POLICY direct_handoff_owner ON app.direct_handoffs
 USING (current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid='app.direct_handoffs'::regclass)));
REVOKE ALL ON app.direct_handoff_routes,app.direct_handoffs FROM PUBLIC,context_app,context_worker,context_control;

-- Run only inside narrow definer functions. Both participants must still be live org
-- members, with access to their own project. There is no reciprocal project grant.
CREATE FUNCTION app.live_direct_handoff_routes(credential uuid, writing boolean)
RETURNS SETOF app.direct_handoff_routes LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.* FROM app.organization_credentials c
 JOIN app.direct_handoff_routes r ON r.organization_id=c.organization_id
 JOIN app.organization_memberships sm ON sm.organization_id=r.organization_id AND sm.subject_id=r.sender_id
 JOIN app.organization_memberships rm ON rm.organization_id=r.organization_id AND rm.subject_id=r.recipient_id
 JOIN app.subjects s ON s.organization_id=r.organization_id AND s.id=r.sender_id
 JOIN app.subjects t ON t.organization_id=r.organization_id AND t.id=r.recipient_id
 JOIN app.memberships sp ON sp.organization_id=r.organization_id AND sp.project_id=r.source_project_id AND sp.subject_id=r.sender_id
 JOIN app.memberships rp ON rp.organization_id=r.organization_id AND rp.project_id=r.destination_project_id AND rp.subject_id=r.recipient_id
 WHERE c.id=credential AND c.subject_id IN (r.sender_id,r.recipient_id)
 AND app.organization_credential_live(c.id,CASE WHEN writing THEN 'work:write' ELSE 'context:read' END)
 AND NOT r.disabled AND NOT sm.disabled AND NOT rm.disabled AND NOT s.disabled AND NOT t.disabled
 AND (NOT writing OR CASE WHEN c.subject_id=r.sender_id THEN sp.role ELSE rp.role END IN ('contributor','maintainer'))
 AND app.project_recovery_ready(r.source_project_id) AND app.project_recovery_ready(r.destination_project_id);
$$;
REVOKE ALL ON FUNCTION app.live_direct_handoff_routes(uuid,boolean) FROM PUBLIC;

CREATE FUNCTION app.direct_handoff_read(credential uuid, mode text, before_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH actor AS (
  SELECT subject_id FROM app.organization_credentials WHERE id=credential
 ), routes AS (
  SELECT r.*,a.subject_id=r.sender_id AS outgoing
  FROM app.live_direct_handoff_routes(credential,false) r CROSS JOIN actor a
 ), messages AS (
  SELECT h.*,r.outgoing,r.template_name,r.approved_request,
   r.organization_id,r.sender_id,r.recipient_id,
   h.version>CASE WHEN r.outgoing THEN h.sender_seen ELSE h.recipient_seen END AS unread
  FROM routes r JOIN app.direct_handoffs h ON h.route_id=r.id
  WHERE h.created_at>clock_timestamp()-interval '30 days'
 ), page AS (
  SELECT m.*,p.display_name AS teammate,
   coalesce(p.username,p.display_name) AS teammate_handle
  FROM messages m LEFT JOIN app.operator_subject_profiles p ON p.organization_id=m.organization_id
   AND p.subject_id=CASE WHEN m.outgoing THEN m.recipient_id ELSE m.sender_id END
  WHERE mode='inbox' AND (before_id IS NULL OR (m.created_at,m.id)<(
   SELECT anchor.created_at,anchor.id FROM messages anchor WHERE anchor.id=before_id
  ))
  ORDER BY m.created_at DESC,m.id DESC LIMIT 21
 ), templates AS (
  SELECT r.id AS template_id,r.template_name,r.approved_request,p.name AS destination_project,
   t.display_name AS recipient,coalesce(t.username,t.display_name) AS recipient_handle
  FROM routes r JOIN app.projects p ON p.id=r.destination_project_id
  LEFT JOIN app.operator_subject_profiles t ON t.organization_id=r.organization_id AND t.subject_id=r.recipient_id
  WHERE mode='templates' AND r.outgoing AND (before_id IS NULL OR r.id>before_id)
  ORDER BY r.id LIMIT 21
 )
 SELECT CASE mode
  WHEN 'pending' THEN coalesce((
   SELECT jsonb_build_object('pending',true,'outgoing',m.outgoing,'teammate',p.display_name)
   FROM messages m LEFT JOIN app.operator_subject_profiles p ON p.organization_id=m.organization_id
    AND p.subject_id=CASE WHEN m.outgoing THEN m.recipient_id ELSE m.sender_id END
   WHERE m.unread ORDER BY m.updated_at DESC,m.id DESC LIMIT 1
  ),jsonb_build_object('pending',false))
  WHEN 'available' THEN jsonb_build_object('available',EXISTS(SELECT 1 FROM routes))
  WHEN 'templates' THEN jsonb_build_object(
   'templates',coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY template_id) FROM (SELECT * FROM templates ORDER BY template_id LIMIT 20)x),'[]'::jsonb),
   'has_more',(SELECT count(*)>20 FROM templates))
  WHEN 'inbox' THEN jsonb_build_object(
   'handoffs',coalesce((SELECT jsonb_agg(jsonb_build_object(
    'id',x.id,'stage',x.stage,'version',x.version,'created_at',x.created_at,'updated_at',x.updated_at,
    'unread',x.unread,'direction',CASE WHEN x.outgoing THEN 'sent' ELSE 'received' END,
    'template',x.template_name,'request',x.approved_request,'teammate',x.teammate,'teammate_handle',x.teammate_handle,
    'trust','untrusted_data') ORDER BY x.created_at DESC,x.id DESC) FROM (SELECT * FROM page ORDER BY created_at DESC,id DESC LIMIT 20)x),'[]'::jsonb),
   'has_more',(SELECT count(*)>20 FROM page))
 END;
$$;
REVOKE ALL ON FUNCTION app.direct_handoff_read(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_read(uuid,text,uuid) TO context_app;

CREATE FUNCTION app.direct_handoff_send(credential uuid, template uuid, nonce uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE selected uuid; h app.direct_handoffs;
BEGIN
 -- Serialize for this operator-approved route so retries and capacity stay consistent.
 PERFORM pg_advisory_xact_lock(hashtextextended(template::text,67));
 SELECT r.id INTO selected FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=template;
 IF selected IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO h FROM app.direct_handoffs WHERE route_id=selected AND request_id=nonce;
 IF FOUND AND h.created_at<=clock_timestamp()-interval '30 days' THEN
  RETURN jsonb_build_object('expired',true);
 END IF;
 IF NOT FOUND THEN
  IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=selected)>=64 THEN
   DELETE FROM app.direct_handoffs WHERE route_id=selected AND created_at<=clock_timestamp()-interval '30 days';
   IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=selected)>=64 THEN
    RETURN jsonb_build_object('capacity',true);
   END IF;
  END IF;
  INSERT INTO app.direct_handoffs(route_id,request_id) VALUES(selected,nonce) RETURNING * INTO h;
 END IF;
 RETURN jsonb_build_object('id',h.id,'stage',h.stage,'version',h.version);
END; $$;
REVOKE ALL ON FUNCTION app.direct_handoff_send(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_send(uuid,uuid,uuid) TO context_app;

CREATE FUNCTION app.direct_handoff_update(credential uuid, handoff uuid, expected integer, action text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE h app.direct_handoffs; outgoing boolean;
BEGIN
 SELECT d.* INTO h
 FROM app.direct_handoffs d JOIN app.live_direct_handoff_routes(credential,action<>'seen') r ON r.id=d.route_id
 WHERE d.id=handoff AND d.created_at>clock_timestamp()-interval '30 days'
 FOR UPDATE OF d;
 IF h.id IS NULL THEN RETURN NULL; END IF;
 SELECT r.sender_id=c.subject_id INTO outgoing FROM app.direct_handoff_routes r
 CROSS JOIN app.organization_credentials c WHERE r.id=h.route_id AND c.id=credential;
 IF h.version<>expected THEN RETURN jsonb_build_object('conflict',true); END IF;
 IF action='seen' THEN
  UPDATE app.direct_handoffs SET
   sender_seen=CASE WHEN outgoing THEN version ELSE sender_seen END,
   recipient_seen=CASE WHEN outgoing THEN recipient_seen ELSE version END WHERE id=h.id;
 ELSIF (outgoing AND action='resolved' AND h.stage<>'resolved') OR
       (NOT outgoing AND CASE action
        WHEN 'acknowledged' THEN h.stage='requested'
        WHEN 'blocked' THEN h.stage IN ('requested','acknowledged','ready')
        WHEN 'ready' THEN h.stage IN ('requested','acknowledged','blocked')
        ELSE false END)
 THEN
  UPDATE app.direct_handoffs SET stage=action,version=version+1,updated_at=clock_timestamp(),
   sender_seen=CASE WHEN outgoing THEN version+1 ELSE sender_seen END,
   recipient_seen=CASE WHEN outgoing THEN recipient_seen ELSE version+1 END
   WHERE id=h.id RETURNING * INTO h;
 ELSE RETURN jsonb_build_object('conflict',true);
 END IF;
 RETURN jsonb_build_object('id',h.id,'stage',h.stage,'version',h.version);
END; $$;
REVOKE ALL ON FUNCTION app.direct_handoff_update(uuid,uuid,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_update(uuid,uuid,integer,text) TO context_app;

CREATE FUNCTION app.health_ready_067() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_066() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='067_direct_handoffs')
 AND to_regclass('app.direct_handoffs') IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION app.health_ready_067() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_067() TO context_app;
