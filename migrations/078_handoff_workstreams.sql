-- Workstream routing is independent of project authorization and local folder names.
CREATE TABLE app.handoff_workstreams (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES app.organizations(id),
 slug text NOT NULL CHECK(slug ~ '^[a-z0-9][a-z0-9-]{0,47}$' AND slug NOT IN ('general','auto')),
 label text NOT NULL CHECK(octet_length(label) BETWEEN 1 AND 80 AND label!~'[[:cntrl:]]'),
 UNIQUE(organization_id,slug)
);
CREATE TABLE app.handoff_workstream_routes (
 workstream_id uuid NOT NULL REFERENCES app.handoff_workstreams(id),
 route_id uuid NOT NULL REFERENCES app.direct_handoff_routes(id),
 PRIMARY KEY(workstream_id,route_id)
);
ALTER TABLE app.direct_handoffs ADD COLUMN workstream_id uuid REFERENCES app.handoff_workstreams(id);
CREATE TABLE app.handoff_chat_focus (
 ref text PRIMARY KEY CHECK(ref ~ '^[0-9a-f]{64}$'),
 credential_id uuid NOT NULL REFERENCES app.organization_credentials(id) ON DELETE CASCADE,
 inferred_workstream uuid REFERENCES app.handoff_workstreams(id),
 explicit_workstream uuid REFERENCES app.handoff_workstreams(id),
 general_only boolean NOT NULL DEFAULT false,
 observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 refreshed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 focused_at timestamptz
);
CREATE INDEX handoff_chat_credential ON app.handoff_chat_focus(credential_id,refreshed_at);
REVOKE ALL ON app.handoff_workstreams,app.handoff_workstream_routes,app.handoff_chat_focus
 FROM PUBLIC,context_app,context_worker,context_control;

CREATE FUNCTION app.available_handoff_workstreams(credential uuid, related_project uuid DEFAULT NULL)
RETURNS SETOF app.handoff_workstreams
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT DISTINCT w.* FROM app.live_direct_handoff_routes(credential,false) r
 JOIN app.handoff_workstream_routes m ON m.route_id=r.id
 JOIN app.handoff_workstreams w ON w.id=m.workstream_id AND w.organization_id=r.organization_id
 JOIN app.organization_credentials c ON c.id=credential
 WHERE related_project IS NULL OR related_project=CASE WHEN c.subject_id=r.sender_id
  THEN r.source_project_id ELSE r.destination_project_id END;
$$;

CREATE FUNCTION app.handoff_chat_workstream(credential uuid,chat text,exclusive boolean)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH active AS (
  SELECT f.*,coalesce(f.explicit_workstream,f.inferred_workstream) AS stream
  FROM app.handoff_chat_focus f
  JOIN app.organization_credentials current_credential ON current_credential.id=credential
  JOIN app.organization_credentials other ON other.id=f.credential_id
   AND other.organization_id=current_credential.organization_id AND other.subject_id=current_credential.subject_id
  WHERE f.refreshed_at>clock_timestamp()-interval '2 hours' AND NOT f.general_only
   AND app.organization_credential_live(f.credential_id,'context:read')
 ), selected AS (
  SELECT a.* FROM active a JOIN app.available_handoff_workstreams(credential) w ON w.id=a.stream
  WHERE a.credential_id=credential AND a.ref=chat
 )
 SELECT s.stream FROM selected s
 WHERE NOT exclusive OR s.ref=(
  SELECT candidate.ref FROM active candidate WHERE candidate.stream=s.stream
  AND EXISTS(SELECT 1 FROM app.available_handoff_workstreams(candidate.credential_id) allowed WHERE allowed.id=candidate.stream)
  ORDER BY candidate.focused_at DESC NULLS LAST,candidate.observed_at,candidate.ref LIMIT 1
 );
$$;

CREATE FUNCTION app.observe_handoff_chat(credential uuid,chat text,project_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE inferred uuid;
BEGIN
 IF chat IS NULL OR chat!~'^[0-9a-f]{64}$' OR NOT EXISTS(SELECT 1 FROM app.available_handoff_workstreams(credential))
 THEN RETURN false; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(credential::text,78));
 DELETE FROM app.handoff_chat_focus WHERE credential_id=credential
  AND refreshed_at<=clock_timestamp()-interval '2 hours';
 IF project_id IS NOT NULL THEN
  SELECT CASE WHEN count(*)=1 THEN (array_agg(w.id))[1] END INTO inferred
  FROM app.available_handoff_workstreams(credential,project_id) w;
 END IF;
 IF (SELECT count(*) FROM app.handoff_chat_focus WHERE credential_id=credential)>=64
 AND NOT EXISTS(SELECT 1 FROM app.handoff_chat_focus WHERE ref=chat AND credential_id=credential)
 THEN RETURN false; END IF;
 INSERT INTO app.handoff_chat_focus(ref,credential_id,inferred_workstream)
 VALUES(chat,credential,inferred) ON CONFLICT(ref) DO UPDATE
 SET inferred_workstream=CASE WHEN project_id IS NULL THEN app.handoff_chat_focus.inferred_workstream ELSE EXCLUDED.inferred_workstream END,refreshed_at=clock_timestamp()
 WHERE app.handoff_chat_focus.credential_id=EXCLUDED.credential_id
 AND ((project_id IS NOT NULL AND app.handoff_chat_focus.inferred_workstream IS DISTINCT FROM EXCLUDED.inferred_workstream)
  OR app.handoff_chat_focus.refreshed_at<clock_timestamp()-interval '5 minutes');
 RETURN EXISTS (SELECT 1 FROM app.handoff_chat_focus WHERE ref=chat AND credential_id=credential);
END; $$;

CREATE FUNCTION app.handoff_chat_scope(credential uuid,chat text,focus text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE resolved uuid; label text;
BEGIN
 IF focus IS NOT NULL THEN
  IF NOT app.organization_credential_live(credential,'context:read') THEN RETURN NULL; END IF;
  IF focus NOT IN ('general','auto') THEN
   SELECT w.id INTO resolved FROM app.available_handoff_workstreams(credential) w WHERE w.slug=focus;
   IF resolved IS NULL THEN RETURN NULL; END IF;
  END IF;
  UPDATE app.handoff_chat_focus SET general_only=focus='general',explicit_workstream=resolved,
   focused_at=CASE WHEN resolved IS NOT NULL THEN clock_timestamp() END
  WHERE credential_id=credential AND ref=chat AND refreshed_at>clock_timestamp()-interval '2 hours';
  IF NOT FOUND THEN RETURN NULL; END IF;
 END IF;
 SELECT w.label INTO label FROM app.handoff_workstreams w
  WHERE w.id=app.handoff_chat_workstream(credential,chat,false);
 RETURN jsonb_strip_nulls(jsonb_build_object('workstream',label,'receives_workstream_notices',
  app.handoff_chat_workstream(credential,chat,true) IS NOT NULL,'workstreams',coalesce((
   SELECT jsonb_agg(jsonb_build_object('slug',w.slug,'label',w.label) ORDER BY w.slug)
   FROM (SELECT * FROM app.available_handoff_workstreams(credential) ORDER BY slug LIMIT 20) w
  ),'[]'::jsonb)));
END; $$;

CREATE FUNCTION app.resolve_workstream_handoff(credential uuid,who text,environment text,tag text,chat text,parent uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE workstream uuid; original app.direct_handoffs; resolved jsonb; choice integer;
BEGIN
 IF parent IS NOT NULL THEN
  SELECT h.* INTO original FROM app.direct_handoffs h JOIN app.live_direct_handoff_routes(credential,false) r ON r.id=h.route_id
  JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.recipient_id
  WHERE h.id=parent AND h.created_at>clock_timestamp()-interval '30 days';
  IF original.id IS NULL THEN RETURN NULL; END IF;
  workstream:=original.workstream_id;
  IF tag IS NOT NULL AND tag IS DISTINCT FROM coalesce((SELECT slug FROM app.handoff_workstreams WHERE id=workstream),'general')
  THEN RETURN jsonb_build_object('conflict',true); END IF;
 ELSIF tag='general' THEN workstream:=NULL;
 ELSIF tag IS NOT NULL THEN
  SELECT w.id INTO workstream FROM app.available_handoff_workstreams(credential) w WHERE w.slug=tag;
  IF workstream IS NULL THEN RETURN NULL; END IF;
 ELSE
  workstream:=app.handoff_chat_workstream(credential,chat,false);
 END IF;
 IF workstream IS NULL AND parent IS NULL THEN RETURN app.resolve_handoff_recipient(credential,who,environment); END IF;
 WITH matches AS (
  SELECT r.id,r.recipient_id,r.update_environments,
   CASE WHEN lower(p.display_name)=lower(who) OR lower(p.username)=lower(who) THEN 0 ELSE 1 END AS rank
  FROM app.live_direct_handoff_routes(credential,true) r
  JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
  JOIN app.operator_subject_profiles p ON p.organization_id=r.organization_id AND p.subject_id=r.recipient_id
  WHERE cardinality(r.update_environments)>0
  AND lower(who) IN(lower(p.display_name),lower(p.username),lower(split_part(p.display_name,' ',1)))
  AND CASE WHEN parent IS NOT NULL THEN app.live_handoff_reply_target(credential,r.id,parent)
   ELSE EXISTS(SELECT 1 FROM app.handoff_workstream_routes m WHERE m.route_id=r.id AND m.workstream_id=workstream) END
 ), named AS (SELECT * FROM matches WHERE rank=(SELECT min(rank) FROM matches)),
 eligible AS (SELECT * FROM named WHERE environment IS NULL OR environment=ANY(update_environments))
 SELECT count(*),(jsonb_agg(jsonb_build_object('template_id',id,'workstream_id',workstream)))->0
 INTO choice,resolved FROM eligible;
 IF choice=0 THEN RETURN NULL; END IF;
 IF choice<>1 THEN RETURN jsonb_build_object('ambiguous',true); END IF;
 RETURN resolved;
END; $$;

CREATE FUNCTION app.inherit_handoff_workstream() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.reply_to IS NOT NULL THEN
  SELECT workstream_id INTO NEW.workstream_id FROM app.direct_handoffs WHERE id=NEW.reply_to;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER inherit_handoff_workstream BEFORE INSERT ON app.direct_handoffs
 FOR EACH ROW EXECUTE FUNCTION app.inherit_handoff_workstream();

CREATE FUNCTION app.send_workstream_handoff(credential uuid,requested_route uuid,nonce uuid,
 stream uuid,kind text,payload jsonb,parent uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route app.direct_handoff_routes; result jsonb; prior app.direct_handoffs; inherited uuid;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(requested_route::text,67));
 SELECT * INTO route FROM app.live_direct_handoff_routes(credential,true) r WHERE r.id=requested_route;
 IF route.id IS NULL THEN RETURN NULL; END IF;
 IF parent IS NOT NULL THEN
  IF NOT app.live_handoff_reply_target(credential,requested_route,parent) THEN RETURN NULL; END IF;
  SELECT workstream_id INTO inherited FROM app.direct_handoffs WHERE id=parent;
  IF inherited IS DISTINCT FROM stream THEN RETURN jsonb_build_object('conflict',true); END IF;
 ELSIF stream IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM app.handoff_workstream_routes m JOIN app.handoff_workstreams w ON w.id=m.workstream_id
  WHERE m.route_id=route.id AND w.id=stream AND w.organization_id=route.organization_id
 ) THEN RETURN NULL;
 END IF;
 SELECT * INTO prior FROM app.direct_handoffs WHERE route_id=route.id AND request_id=nonce;
 IF prior.id IS NOT NULL AND prior.workstream_id IS DISTINCT FROM stream
 THEN RETURN jsonb_build_object('conflict',true); END IF;
 CASE kind
  WHEN 'status' THEN result:=app.direct_handoff_send_update(credential,requested_route,nonce,payload);
  WHEN 'coordination' THEN result:=app.send_routine_handoff(credential,requested_route,nonce,
   ARRAY(SELECT jsonb_array_elements_text(payload)),false,false);
  WHEN 'message' THEN result:=app.send_agent_handoff(credential,requested_route,nonce,payload,parent);
  ELSE RETURN NULL;
 END CASE;
 IF result?'id' THEN
  UPDATE app.direct_handoffs SET workstream_id=stream WHERE id=(result->>'id')::uuid AND route_id=route.id
   AND workstream_id IS DISTINCT FROM stream;
  IF stream IS NOT NULL THEN
   RETURN result||jsonb_build_object('workstream',(SELECT w.label FROM app.handoff_workstreams w WHERE w.id=stream));
  END IF;
 END IF;
 RETURN result;
END; $$;

REVOKE ALL ON FUNCTION app.available_handoff_workstreams(uuid,uuid),app.handoff_chat_workstream(uuid,text,boolean),
 app.observe_handoff_chat(uuid,text,uuid),app.handoff_chat_scope(uuid,text,text),
 app.resolve_workstream_handoff(uuid,text,text,text,text,uuid),app.inherit_handoff_workstream(),
 app.send_workstream_handoff(uuid,uuid,uuid,uuid,text,jsonb,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.observe_handoff_chat(uuid,text,uuid),app.handoff_chat_scope(uuid,text,text),
 app.resolve_workstream_handoff(uuid,text,text,text,text,uuid),
 app.send_workstream_handoff(uuid,uuid,uuid,uuid,text,jsonb,uuid) TO context_app;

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
  SELECT r.id AS template_id,r.template_name,r.approved_request,p.name AS destination_project,
   r.update_environments,t.display_name AS recipient,coalesce(t.username,t.display_name) AS recipient_handle
  FROM routes r JOIN app.projects p ON p.id=r.destination_project_id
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

CREATE OR REPLACE FUNCTION app.direct_handoff_read_with_notes(credential uuid, mode text, before_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb:=app.direct_handoff_read_base(credential,mode,before_id);
BEGIN
 IF result IS NULL THEN RETURN result; END IF;
 IF mode<>'inbox' THEN RETURN result; END IF;
 RETURN jsonb_set(result,'{handoffs}',coalesce((
 SELECT jsonb_agg(CASE WHEN h.approved_note IS NULL THEN e.item
 ELSE e.item||jsonb_build_object('request',h.approved_note,'template','Teammate message')
 || CASE WHEN h.reply_to IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('reply_to',h.reply_to) END END ORDER BY e.ordinality)
 FROM jsonb_array_elements(result->'handoffs') WITH ORDINALITY e(item,ordinality)
 LEFT JOIN app.direct_handoffs h ON h.id=(e.item->>'id')::uuid
 ),'[]'::jsonb));
END; $$;

-- The scope here filters an already authorized personal inbox. No scope
-- selection can make a different person's route visible.
CREATE FUNCTION app.routed_handoff_read(credential uuid,mode text,before_id uuid,chat text,tag text,include_all boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE previous text:=current_setting('app.handoff_workstream',true); selected uuid; result jsonb;
BEGIN
 IF tag IS NOT NULL THEN
  SELECT w.id INTO selected FROM app.available_handoff_workstreams(credential) w WHERE w.slug=tag;
  IF selected IS NULL THEN RETURN NULL; END IF;
 ELSIF NOT include_all THEN selected:=app.handoff_chat_workstream(credential,chat,true);
 END IF;
 PERFORM set_config('app.handoff_workstream',CASE WHEN include_all THEN 'all' ELSE coalesce(selected::text,'') END,true);
 result:=app.direct_handoff_read(credential,mode,before_id);
 PERFORM set_config('app.handoff_workstream',coalesce(previous,''),true);
 RETURN result;
END; $$;
REVOKE ALL ON FUNCTION app.routed_handoff_read(uuid,text,uuid,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.routed_handoff_read(uuid,text,uuid,text,text,boolean) TO context_app;

CREATE FUNCTION app.health_ready_078() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_077() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='078_handoff_workstreams');
$$;
REVOKE ALL ON FUNCTION app.health_ready_078() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_078() TO context_app;
