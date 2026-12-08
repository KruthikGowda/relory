-- A standing operator route admits only bounded coordination data. It never
-- authorizes a source excerpt, conversation text, or a new project audience.
ALTER TABLE app.direct_handoff_routes ADD COLUMN update_environments text[] NOT NULL DEFAULT '{}'
 CHECK (array_position(update_environments,NULL) IS NULL AND cardinality(update_environments)<=4
 AND update_environments <@ ARRAY['pilot','development','staging','production']::text[]);
ALTER TABLE app.direct_handoffs ADD COLUMN coordination_update jsonb;
CREATE UNIQUE INDEX direct_coordination_active_pair ON app.direct_handoff_routes
 (organization_id,sender_id,recipient_id,source_project_id,destination_project_id)
 WHERE NOT disabled AND cardinality(update_environments)>0;

CREATE FUNCTION app.valid_direct_coordination_update(payload jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE counts jsonb;
BEGIN
 IF jsonb_typeof(payload) IS DISTINCT FROM 'object'
  OR NOT (payload ?& ARRAY['environment','topic','state'])
  OR (payload-'environment'-'topic'-'state'-'checks') <> '{}'::jsonb
  OR coalesce(payload->>'environment','') NOT IN ('pilot','development','staging','production')
  OR coalesce(payload->>'topic','') NOT IN ('connectivity','gateway','configuration','deployment','health_check','smoke_test')
  OR coalesce(payload->>'state','') NOT IN ('checking','ready','blocked','completed','needs_input')
 THEN RETURN false; END IF;
 IF NOT payload ? 'checks' THEN RETURN true; END IF;
 counts:=payload->'checks';
 RETURN jsonb_typeof(counts)='object'
  AND (counts ?& ARRAY['passed','failed'])
  AND (counts-'passed'-'failed')='{}'::jsonb
  AND jsonb_typeof(counts->'passed')='number' AND (counts->>'passed')~'^(0|[1-9][0-9]{0,2}|1000)$'
  AND jsonb_typeof(counts->'failed')='number' AND (counts->>'failed')~'^(0|[1-9][0-9]{0,2}|1000)$';
END; $$;
REVOKE ALL ON FUNCTION app.valid_direct_coordination_update(jsonb) FROM PUBLIC;
ALTER TABLE app.direct_handoffs ADD CONSTRAINT direct_coordination_payload
 CHECK (coordination_update IS NULL OR app.valid_direct_coordination_update(coordination_update));

CREATE OR REPLACE FUNCTION app.direct_handoff_read(credential uuid, mode text, before_id uuid)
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
   r.update_environments,t.display_name AS recipient,coalesce(t.username,t.display_name) AS recipient_handle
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
   'templates',coalesce((SELECT jsonb_agg(CASE WHEN cardinality(x.update_environments)=0 THEN to_jsonb(x)-'update_environments' ELSE to_jsonb(x) END ORDER BY template_id) FROM (SELECT * FROM templates ORDER BY template_id LIMIT 20)x),'[]'::jsonb),
   'has_more',(SELECT count(*)>20 FROM templates))
  WHEN 'inbox' THEN jsonb_build_object(
   'handoffs',coalesce((SELECT jsonb_agg((jsonb_build_object(
    'id',x.id,'stage',x.stage,'version',x.version,'created_at',x.created_at,'updated_at',x.updated_at,
    'unread',x.unread,'direction',CASE WHEN x.outgoing THEN 'sent' ELSE 'received' END,
    'template',x.template_name,'request',x.approved_request,'teammate',x.teammate,'teammate_handle',x.teammate_handle,
    'trust','untrusted_data') || CASE WHEN x.coordination_update IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('coordination_update',x.coordination_update) END) ORDER BY x.created_at DESC,x.id DESC) FROM (SELECT * FROM page ORDER BY created_at DESC,id DESC LIMIT 20)x),'[]'::jsonb),
   'has_more',(SELECT count(*)>20 FROM page))
 END;
$$;
REVOKE ALL ON FUNCTION app.direct_handoff_read(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_read(uuid,text,uuid) TO context_app;

CREATE FUNCTION app.store_direct_handoff(credential uuid, template uuid, nonce uuid, update_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE selected app.direct_handoff_routes; h app.direct_handoffs;
BEGIN
 -- Reject unauthorized callers before taking the route lock.
 SELECT r.* INTO selected FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=template;
 IF selected.id IS NULL THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(template::text,67));
 SELECT r.* INTO selected FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=template;
 IF selected.id IS NULL THEN RETURN NULL; END IF;
 IF nonce IS NULL OR (update_data IS NULL) IS DISTINCT FROM (cardinality(selected.update_environments)=0) THEN
  RETURN jsonb_build_object('invalid',true);
 END IF;
 IF update_data IS NOT NULL AND (
  NOT app.valid_direct_coordination_update(update_data)
  OR NOT ((update_data->>'environment')=ANY(selected.update_environments))
 ) THEN RETURN jsonb_build_object('invalid',true); END IF;
 SELECT * INTO h FROM app.direct_handoffs WHERE route_id=selected.id AND request_id=nonce;
 IF FOUND AND h.created_at<=clock_timestamp()-interval '30 days' THEN
  RETURN jsonb_build_object('expired',true);
 END IF;
 IF FOUND AND h.coordination_update IS DISTINCT FROM update_data THEN
  RETURN jsonb_build_object('conflict',true);
 END IF;
 IF NOT FOUND THEN
  IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=selected.id)>=64 THEN
   DELETE FROM app.direct_handoffs WHERE route_id=selected.id AND created_at<=clock_timestamp()-interval '30 days';
   IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=selected.id)>=64 THEN
    RETURN jsonb_build_object('capacity',true);
   END IF;
  END IF;
  INSERT INTO app.direct_handoffs(route_id,request_id,coordination_update) VALUES(selected.id,nonce,update_data) RETURNING * INTO h;
 END IF;
 RETURN jsonb_build_object('id',h.id,'stage',h.stage,'version',h.version);
END; $$;
REVOKE ALL ON FUNCTION app.store_direct_handoff(uuid,uuid,uuid,jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.direct_handoff_send(credential uuid, template uuid, nonce uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.store_direct_handoff(credential,template,nonce,NULL);
$$;

CREATE FUNCTION app.direct_handoff_send_update(credential uuid, route uuid, nonce uuid, update_data jsonb)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT CASE WHEN update_data IS NULL THEN jsonb_build_object('invalid',true)
             ELSE app.store_direct_handoff(credential,route,nonce,update_data) END;
$$;
REVOKE ALL ON FUNCTION app.direct_handoff_send_update(uuid,uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_send_update(uuid,uuid,uuid,jsonb) TO context_app;

CREATE FUNCTION app.health_ready_069() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_068() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='069_direct_coordination');
$$;
REVOKE ALL ON FUNCTION app.health_ready_069() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_069() TO context_app;
