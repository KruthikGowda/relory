-- Default routes carry bounded coordination only. They have no project membership
-- or project identity and cannot authorize source, document or action access.
ALTER TABLE app.direct_handoff_routes
 ALTER COLUMN source_project_id DROP NOT NULL,
 ALTER COLUMN destination_project_id DROP NOT NULL,
 ADD COLUMN default_coordination boolean NOT NULL DEFAULT false,
 ADD CONSTRAINT direct_handoff_route_project_shape CHECK (
  (default_coordination AND source_project_id IS NULL AND destination_project_id IS NULL)
  OR (NOT default_coordination AND source_project_id IS NOT NULL AND destination_project_id IS NOT NULL)
 );
CREATE UNIQUE INDEX default_coordination_pair ON app.direct_handoff_routes
 (organization_id,sender_id,recipient_id) WHERE default_coordination;

-- The original function continues to enforce project access for named routes.
ALTER FUNCTION app.live_direct_handoff_routes(uuid,boolean) RENAME TO live_named_handoff_routes;
REVOKE ALL ON FUNCTION app.live_named_handoff_routes(uuid,boolean) FROM PUBLIC,context_app;
CREATE FUNCTION app.live_direct_handoff_routes(credential uuid,writing boolean)
RETURNS SETOF app.direct_handoff_routes LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.* FROM app.live_named_handoff_routes(credential,writing) r WHERE NOT r.default_coordination
 AND app.workspace_access(r.source_project_id,r.sender_id)
 AND app.workspace_access(r.destination_project_id,r.recipient_id)
 UNION ALL
 SELECT r.* FROM app.direct_handoff_routes r
 JOIN app.organization_credentials c ON c.id=credential AND c.organization_id=r.organization_id
  AND c.subject_id IN (r.sender_id,r.recipient_id)
 JOIN app.organization_memberships sm ON sm.organization_id=r.organization_id AND sm.subject_id=r.sender_id
 JOIN app.organization_memberships rm ON rm.organization_id=r.organization_id AND rm.subject_id=r.recipient_id
 JOIN app.subjects s ON s.organization_id=r.organization_id AND s.id=r.sender_id
 JOIN app.subjects t ON t.organization_id=r.organization_id AND t.id=r.recipient_id
 WHERE r.default_coordination AND NOT r.disabled AND NOT sm.disabled AND NOT rm.disabled
 AND NOT s.disabled AND NOT t.disabled
 AND app.organization_credential_live(credential,CASE WHEN writing THEN 'work:write' ELSE 'context:read' END)
 AND EXISTS (SELECT 1 FROM app.organization_credentials other
  WHERE other.organization_id=r.organization_id
   AND other.subject_id=CASE WHEN c.subject_id=r.sender_id THEN r.recipient_id ELSE r.sender_id END
   AND app.organization_credential_live(other.id,'context:read'))
 AND NOT EXISTS (SELECT 1 FROM app.direct_handoff_routes denied
  WHERE denied.organization_id=r.organization_id AND NOT denied.default_coordination
  AND ((denied.sender_id=r.sender_id AND denied.recipient_id=r.recipient_id)
    OR (denied.sender_id=r.recipient_id AND denied.recipient_id=r.sender_id)));
$$;
REVOKE ALL ON FUNCTION app.live_direct_handoff_routes(uuid,boolean) FROM PUBLIC;

-- Create a route only for an unambiguous exact directory match. Existing
-- operator routes (including disabled ones) retain precedence and restrictions.
CREATE FUNCTION app.ensure_default_coordination(credential uuid,who text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor app.organization_credentials; recipient uuid; matches integer;
BEGIN
 IF who IS NULL OR NOT app.organization_credential_live(credential,'work:write') THEN RETURN; END IF;
 SELECT * INTO actor FROM app.organization_credentials WHERE id=credential;
 SELECT count(DISTINCT p.subject_id),(array_agg(p.subject_id))[1] INTO matches,recipient
 FROM app.operator_subject_profiles p
 JOIN app.organization_memberships m ON m.organization_id=p.organization_id AND m.subject_id=p.subject_id
 JOIN app.subjects s ON s.organization_id=p.organization_id AND s.id=p.subject_id
 WHERE p.organization_id=actor.organization_id AND p.subject_id<>actor.subject_id
 AND NOT m.disabled AND NOT s.disabled
 AND (lower(p.username)=lower(trim(who)) OR lower(p.display_name)=lower(trim(who)))
 AND EXISTS (SELECT 1 FROM app.organization_credentials c WHERE c.organization_id=actor.organization_id
  AND c.subject_id=p.subject_id AND app.organization_credential_live(c.id,'context:read'));
 IF matches<>1 THEN RETURN; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(actor.organization_id::text||':'||
  least(actor.subject_id,recipient)::text||':'||greatest(actor.subject_id,recipient)::text,87));
 IF EXISTS (SELECT 1 FROM app.direct_handoff_routes r WHERE r.organization_id=actor.organization_id
  AND NOT r.default_coordination AND
  ((r.sender_id=actor.subject_id AND r.recipient_id=recipient)
   OR (r.sender_id=recipient AND r.recipient_id=actor.subject_id))) THEN RETURN; END IF;
 INSERT INTO app.direct_handoff_routes(organization_id,sender_id,recipient_id,source_project_id,
  destination_project_id,template_name,approved_request,update_environments,default_coordination)
 VALUES(actor.organization_id,actor.subject_id,recipient,NULL,NULL,'Teammate coordination',
  'Please review this coordination update.',ARRAY['pilot','development','staging','production'],true)
 ON CONFLICT (organization_id,sender_id,recipient_id) WHERE default_coordination DO NOTHING;
END; $$;
REVOKE ALL ON FUNCTION app.ensure_default_coordination(uuid,text) FROM PUBLIC;

ALTER FUNCTION app.resolve_workstream_handoff(uuid,text,text,text,text,uuid) RENAME TO resolve_workstream_handoff_named;
REVOKE ALL ON FUNCTION app.resolve_workstream_handoff_named(uuid,text,text,text,text,uuid) FROM context_app;
CREATE FUNCTION app.resolve_workstream_handoff(credential uuid,who text,environment text,tag text,chat text,parent uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb;
BEGIN
 result:=app.resolve_workstream_handoff_named(credential,who,environment,tag,chat,parent);
 IF result ? 'template_id' AND EXISTS (
  SELECT 1 FROM app.direct_handoff_routes r JOIN app.operator_subject_profiles p
   ON p.organization_id=r.organization_id AND p.subject_id=r.recipient_id
  WHERE r.id=(result->>'template_id')::uuid AND r.default_coordination
   AND NOT coalesce(lower(p.username)=lower(trim(who)) OR lower(p.display_name)=lower(trim(who)),false)
 ) THEN RETURN NULL; END IF;
 IF result IS NOT NULL OR parent IS NOT NULL OR (tag IS NOT NULL AND tag<>'general') THEN RETURN result; END IF;
 PERFORM app.ensure_default_coordination(credential,who);
 RETURN app.resolve_workstream_handoff_named(credential,who,environment,coalesce(tag,'general'),chat,parent);
END; $$;
REVOKE ALL ON FUNCTION app.resolve_workstream_handoff(uuid,text,text,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_workstream_handoff(uuid,text,text,text,text,uuid) TO context_app;

CREATE OR REPLACE FUNCTION app.direct_handoff_read_base(credential uuid, mode text, before_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH actor AS (
  SELECT subject_id FROM app.organization_credentials WHERE id=credential
 ), routes AS (
  SELECT r.*,a.subject_id=r.sender_id AS outgoing
  FROM app.live_direct_handoff_routes(credential,false) r CROSS JOIN actor a
 ), messages AS (
  SELECT h.*,r.outgoing,r.template_name,r.approved_request,
   r.organization_id,r.sender_id,r.recipient_id,w.label AS workstream,
   h.version>CASE WHEN r.outgoing THEN h.sender_seen ELSE h.recipient_seen END AS unread
  FROM routes r JOIN app.direct_handoffs h ON h.route_id=r.id
  LEFT JOIN app.handoff_workstreams w ON w.id=h.workstream_id AND w.organization_id=r.organization_id
  WHERE h.created_at>clock_timestamp()-interval '30 days'
   AND (h.workstream_id IS NULL OR current_setting('app.handoff_workstream',true) IN ('all',h.workstream_id::text))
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
  SELECT r.id AS template_id,r.template_name,r.approved_request,coalesce(p.name,'Organization coordination') AS destination_project,
   r.update_environments,t.display_name AS recipient,coalesce(t.username,t.display_name) AS recipient_handle
  FROM routes r LEFT JOIN app.projects p ON p.id=r.destination_project_id
  LEFT JOIN app.operator_subject_profiles t ON t.organization_id=r.organization_id AND t.subject_id=r.recipient_id
  WHERE mode='templates' AND r.outgoing AND (before_id IS NULL OR r.id>before_id)
  ORDER BY r.id LIMIT 21
 )
 SELECT CASE mode
  WHEN 'pending' THEN coalesce((
   SELECT jsonb_build_object('pending',true,'outgoing',m.outgoing,'teammate',p.display_name,'reply',m.reply_to IS NOT NULL AND NOT m.outgoing)
    ||CASE WHEN m.workstream IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('workstream',m.workstream) END
   FROM messages m LEFT JOIN app.operator_subject_profiles p ON p.organization_id=m.organization_id
    AND p.subject_id=CASE WHEN m.outgoing THEN m.recipient_id ELSE m.sender_id END
   WHERE m.unread ORDER BY m.updated_at DESC,m.id DESC LIMIT 1
  ),jsonb_build_object('pending',false))
  WHEN 'available' THEN jsonb_build_object('available',EXISTS(SELECT 1 FROM routes))
  WHEN 'templates' THEN jsonb_build_object(
   'templates',coalesce((SELECT jsonb_agg(CASE WHEN cardinality(x.update_environments)=0 THEN to_jsonb(x)-'update_environments' ELSE to_jsonb(x) END ORDER BY template_id) FROM (SELECT * FROM templates ORDER BY template_id LIMIT 20)x),'[]'::jsonb),
   'has_more',(SELECT count(*)>20 FROM templates))
  WHEN 'inbox' THEN jsonb_build_object(
   'handoffs',coalesce((SELECT jsonb_agg((jsonb_build_object(
    'id',x.id,'stage',x.stage,'version',x.version,'created_at',x.created_at,'updated_at',x.updated_at,
    'unread',x.unread,'direction',CASE WHEN x.outgoing THEN 'sent' ELSE 'received' END,
    'template',x.template_name,'request',x.approved_request,'teammate',x.teammate,'teammate_handle',x.teammate_handle,
    'trust','untrusted_data')
    ||CASE WHEN x.workstream IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('workstream',x.workstream) END
    || CASE WHEN x.coordination_update IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('coordination_update',x.coordination_update) END) ORDER BY x.created_at DESC,x.id DESC) FROM (SELECT * FROM page ORDER BY created_at DESC,id DESC LIMIT 20)x),'[]'::jsonb),
   'has_more',(SELECT count(*)>20 FROM page))
 END;
$$;

-- Tool availability can be established before a pair has sent its first
-- update. Listing templates materializes only the caller's eligible routes.
ALTER FUNCTION app.direct_handoff_read(uuid,text,uuid) RENAME TO direct_handoff_read_without_defaults;
REVOKE ALL ON FUNCTION app.direct_handoff_read_without_defaults(uuid,text,uuid) FROM PUBLIC,context_app;
CREATE FUNCTION app.direct_handoff_read(credential uuid,mode text,before_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb; candidate record; actor app.organization_credentials;
BEGIN
 IF mode='templates' AND app.organization_credential_live(credential,'work:write') THEN
  SELECT * INTO actor FROM app.organization_credentials WHERE id=credential;
  FOR candidate IN SELECT p.display_name FROM app.operator_subject_profiles p
   JOIN app.organization_memberships m ON m.organization_id=p.organization_id AND m.subject_id=p.subject_id
   WHERE p.organization_id=actor.organization_id AND p.subject_id<>actor.subject_id AND NOT m.disabled
  LOOP
   PERFORM app.ensure_default_coordination(credential,candidate.display_name);
  END LOOP;
 END IF;
 result:=app.direct_handoff_read_without_defaults(credential,mode,before_id);
 IF mode='available' AND coalesce((result->>'available')::boolean,false)=false
  AND app.organization_credential_live(credential,'work:write') THEN
  SELECT * INTO actor FROM app.organization_credentials WHERE id=credential;
  IF EXISTS (
   SELECT 1 FROM app.operator_subject_profiles p
   JOIN app.organization_memberships m ON m.organization_id=p.organization_id AND m.subject_id=p.subject_id
   JOIN app.subjects t ON t.organization_id=p.organization_id AND t.id=p.subject_id
   WHERE p.organization_id=actor.organization_id AND p.subject_id<>actor.subject_id
    AND NOT m.disabled AND NOT t.disabled
    AND EXISTS(SELECT 1 FROM app.organization_credentials c WHERE c.organization_id=actor.organization_id
     AND c.subject_id=p.subject_id AND app.organization_credential_live(c.id,'context:read'))
    AND NOT EXISTS(SELECT 1 FROM app.direct_handoff_routes r WHERE r.organization_id=actor.organization_id
     AND ((r.sender_id=actor.subject_id AND r.recipient_id=p.subject_id)
       OR (r.sender_id=p.subject_id AND r.recipient_id=actor.subject_id)))
    AND (SELECT count(*) FROM app.operator_subject_profiles other
     WHERE other.organization_id=actor.organization_id AND lower(other.display_name)=lower(p.display_name))=1
  ) THEN RETURN jsonb_build_object('available',true); END IF;
 END IF;
 RETURN result;
END; $$;
REVOKE ALL ON FUNCTION app.direct_handoff_read(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_read(uuid,text,uuid) TO context_app;

-- No source reference or free-form material may be stored on a default route.
-- Routine text is generated from this closed vocabulary by send_routine_handoff.
CREATE FUNCTION app.guard_default_coordination() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM app.direct_handoff_routes r WHERE r.id=NEW.route_id AND r.default_coordination) THEN
  IF NEW.compose_body IS NOT NULL OR NEW.document_sections IS NOT NULL OR NEW.document_input_digest IS NOT NULL
   OR NEW.reply_to IS NOT NULL OR NEW.team_id IS NOT NULL OR NEW.workstream_id IS NOT NULL
   OR (NEW.approved_note IS NOT NULL AND NEW.approved_note !~
    '^Could you help check (routing|edge authentication|runtime configuration|sign-up|deployment readiness|the proposed file change|the proposed destructive change|the data access request|the coordination request)(, (routing|edge authentication|runtime configuration|sign-up|deployment readiness|the proposed file change|the proposed destructive change|the data access request|the coordination request)){0,4} and reply with your findings[?]$')
  THEN RAISE EXCEPTION 'Default coordination accepts structured updates only' USING ERRCODE='PT087'; END IF;
 END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION app.guard_default_coordination() FROM PUBLIC;
CREATE TRIGGER guard_default_coordination BEFORE INSERT OR UPDATE ON app.direct_handoffs
 FOR EACH ROW EXECUTE FUNCTION app.guard_default_coordination();

-- Source authorization remains unchanged for named routes and is always
-- denied for default coordination.
ALTER FUNCTION app.handoff_verified_source(app.direct_handoff_routes,uuid,integer) RENAME TO handoff_verified_named_source;
CREATE FUNCTION app.handoff_verified_source(route app.direct_handoff_routes,record_id uuid,version_id integer)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT NOT route.default_coordination AND app.handoff_verified_named_source(route,record_id,version_id);
$$;
REVOKE ALL ON FUNCTION app.handoff_verified_named_source(app.direct_handoff_routes,uuid,integer),
 app.handoff_verified_source(app.direct_handoff_routes,uuid,integer) FROM PUBLIC;

-- Reject document and custom-note entry points before resolving any source text.
ALTER FUNCTION app.send_handoff_parts(uuid,uuid,uuid,jsonb,uuid,boolean) RENAME TO send_named_handoff_parts;
REVOKE ALL ON FUNCTION app.send_named_handoff_parts(uuid,uuid,uuid,jsonb,uuid,boolean) FROM PUBLIC;
CREATE FUNCTION app.send_handoff_parts(credential uuid,requested_route uuid,nonce uuid,sections jsonb,parent uuid,require_shared_text boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM app.direct_handoff_routes WHERE id=requested_route AND default_coordination)
 THEN RETURN NULL; END IF;
 RETURN app.send_named_handoff_parts(credential,requested_route,nonce,sections,parent,require_shared_text);
END; $$;
REVOKE ALL ON FUNCTION app.send_handoff_parts(uuid,uuid,uuid,jsonb,uuid,boolean) FROM PUBLIC;

ALTER FUNCTION app.send_handoff_document(uuid,uuid,uuid,jsonb,uuid) RENAME TO send_named_handoff_document;
REVOKE ALL ON FUNCTION app.send_named_handoff_document(uuid,uuid,uuid,jsonb,uuid) FROM PUBLIC,context_app;
CREATE FUNCTION app.send_handoff_document(credential uuid,requested_route uuid,nonce uuid,sections jsonb,parent uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM app.direct_handoff_routes WHERE id=requested_route AND default_coordination) THEN RETURN NULL; END IF;
 RETURN app.send_named_handoff_document(credential,requested_route,nonce,sections,parent);
END; $$;
REVOKE ALL ON FUNCTION app.send_handoff_document(uuid,uuid,uuid,jsonb,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.send_handoff_document(uuid,uuid,uuid,jsonb,uuid) TO context_app;

ALTER FUNCTION app.draft_direct_handoff(uuid,uuid,uuid,text,uuid) RENAME TO draft_named_handoff;
REVOKE ALL ON FUNCTION app.draft_named_handoff(uuid,uuid,uuid,text,uuid) FROM PUBLIC,context_app;
CREATE FUNCTION app.draft_direct_handoff(credential uuid,route uuid,nonce uuid,note text,parent uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM app.direct_handoff_routes WHERE id=route AND default_coordination) THEN RETURN NULL; END IF;
 RETURN app.draft_named_handoff(credential,route,nonce,note,parent);
END; $$;
REVOKE ALL ON FUNCTION app.draft_direct_handoff(uuid,uuid,uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.draft_direct_handoff(uuid,uuid,uuid,text,uuid) TO context_app;

CREATE FUNCTION app.health_ready_087() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_086() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='087_default_coordination');
$$;
REVOKE ALL ON FUNCTION app.health_ready_087() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_087() TO context_app;
