ALTER TABLE app.direct_handoffs ADD COLUMN approved_note text
 CHECK(approved_note IS NULL OR octet_length(approved_note) BETWEEN 1 AND 1000);
ALTER TABLE app.direct_handoffs ADD COLUMN reply_to uuid REFERENCES app.direct_handoffs(id) ON DELETE SET NULL;
CREATE TABLE app.direct_handoff_drafts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 route_id uuid NOT NULL REFERENCES app.direct_handoff_routes(id),
 credential_id uuid NOT NULL REFERENCES app.organization_credentials(id),
 request_id uuid NOT NULL,
 body text NOT NULL CHECK(octet_length(body) BETWEEN 1 AND 1000 AND length(trim(body))>0),
 reply_to uuid REFERENCES app.direct_handoffs(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 handoff_id uuid REFERENCES app.direct_handoffs(id) ON DELETE SET NULL,
 UNIQUE(route_id,request_id)
);
REVOKE ALL ON app.direct_handoff_drafts FROM PUBLIC,context_app,context_worker,context_control;

CREATE FUNCTION app.live_handoff_reply_target(credential uuid, route uuid, parent uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(
  SELECT 1 FROM app.direct_handoff_routes outgoing
  JOIN app.live_direct_handoff_routes(credential,false) incoming
   ON incoming.organization_id=outgoing.organization_id
   AND incoming.sender_id=outgoing.recipient_id AND incoming.recipient_id=outgoing.sender_id
   AND incoming.source_project_id=outgoing.destination_project_id
   AND incoming.destination_project_id=outgoing.source_project_id
  JOIN app.direct_handoffs h ON h.route_id=incoming.id
  WHERE outgoing.id=route AND h.id=parent AND h.created_at>clock_timestamp()-interval '30 days'
 );
$$;
REVOKE ALL ON FUNCTION app.live_handoff_reply_target(uuid,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION app.draft_direct_handoff(credential uuid, route uuid, nonce uuid, note text, parent uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE selected app.direct_handoff_routes; draft app.direct_handoff_drafts;
BEGIN
 SELECT r.* INTO selected FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=route;
 IF selected.id IS NULL THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(route::text,67));
 SELECT r.* INTO selected FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=route;
 IF selected.id IS NULL THEN RETURN NULL; END IF;
 IF nonce IS NULL OR note IS NULL OR octet_length(note) NOT BETWEEN 1 AND 1000 OR length(trim(note))=0
 THEN RETURN jsonb_build_object('invalid',true); END IF;
 IF parent IS NOT NULL AND NOT app.live_handoff_reply_target(credential,route,parent) THEN RETURN NULL; END IF;
 DELETE FROM app.direct_handoff_drafts WHERE route_id=route AND created_at<=clock_timestamp()-interval '7 days';
 SELECT * INTO draft FROM app.direct_handoff_drafts WHERE route_id=route AND request_id=nonce;
 IF FOUND AND (draft.body<>note OR draft.reply_to IS DISTINCT FROM parent) THEN RETURN jsonb_build_object('conflict',true); END IF;
 IF NOT FOUND THEN
  IF (SELECT count(*) FROM app.direct_handoff_drafts WHERE route_id=route)>=64
  THEN RETURN jsonb_build_object('capacity',true); END IF;
  INSERT INTO app.direct_handoff_drafts(route_id,credential_id,request_id,body,reply_to)
  VALUES(route,credential,nonce,note,parent) RETURNING * INTO draft;
 END IF;
 RETURN jsonb_build_object('draft_id',draft.id,'stage',CASE WHEN draft.handoff_id IS NULL THEN 'pending_review' ELSE 'sent' END);
END; $$;
REVOKE ALL ON FUNCTION app.draft_direct_handoff(uuid,uuid,uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.draft_direct_handoff(uuid,uuid,uuid,text,uuid) TO context_app;

CREATE FUNCTION app.control_handoff_drafts() RETURNS SETOF jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',d.id,'body',d.body,'digest',encode(sha256(convert_to(d.body,'UTF8')),'hex'),
 'sender',s.display_name,'recipient',t.display_name,'destination',p.name,'reply_to',d.reply_to)
 FROM app.direct_handoff_drafts d
 JOIN app.direct_handoff_routes r ON r.id=d.route_id
 JOIN app.operator_subject_profiles s ON s.organization_id=r.organization_id AND s.subject_id=r.sender_id
 JOIN app.operator_subject_profiles t ON t.organization_id=r.organization_id AND t.subject_id=r.recipient_id
 JOIN app.projects p ON p.organization_id=r.organization_id AND p.id=r.destination_project_id
 WHERE r.organization_id=app.control_organization() AND NOT r.disabled
 AND d.handoff_id IS NULL AND d.created_at>clock_timestamp()-interval '7 days'
 AND EXISTS(SELECT 1 FROM app.live_direct_handoff_routes(d.credential_id,true) eligible WHERE eligible.id=r.id)
 AND (d.reply_to IS NULL OR app.live_handoff_reply_target(d.credential_id,r.id,d.reply_to))
 ORDER BY d.created_at DESC,d.id LIMIT 32;
$$;

CREATE FUNCTION app.control_approve_handoff_draft(draft_id uuid, body_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization(); selected uuid; d app.direct_handoff_drafts; h app.direct_handoffs;
BEGIN
 SELECT r.id INTO selected FROM app.direct_handoff_drafts x JOIN app.direct_handoff_routes r ON r.id=x.route_id
 WHERE x.id=draft_id AND r.organization_id=org;
 IF selected IS NULL THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(selected::text,67));
 SELECT x.* INTO d FROM app.direct_handoff_drafts x JOIN app.direct_handoff_routes r ON r.id=x.route_id
 WHERE x.id=draft_id AND r.organization_id=org AND NOT r.disabled AND x.created_at>clock_timestamp()-interval '7 days'
 AND EXISTS(SELECT 1 FROM app.live_direct_handoff_routes(x.credential_id,true) eligible WHERE eligible.id=r.id)
 AND (x.reply_to IS NULL OR app.live_handoff_reply_target(x.credential_id,r.id,x.reply_to))
 FOR UPDATE OF x;
 IF d.id IS NULL THEN RETURN NULL; END IF;
 IF body_digest IS DISTINCT FROM encode(sha256(convert_to(d.body,'UTF8')),'hex')
 THEN RETURN jsonb_build_object('conflict',true); END IF;
 IF d.handoff_id IS NOT NULL THEN RETURN jsonb_build_object('id',d.handoff_id); END IF;
 IF EXISTS(SELECT 1 FROM app.direct_handoffs WHERE route_id=selected AND request_id=d.request_id)
 THEN RETURN jsonb_build_object('conflict',true); END IF;
 IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=selected)>=64 THEN
  DELETE FROM app.direct_handoffs WHERE route_id=selected AND created_at<=clock_timestamp()-interval '30 days';
  IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=selected)>=64
  THEN RETURN jsonb_build_object('capacity',true); END IF;
 END IF;
 INSERT INTO app.direct_handoffs(route_id,request_id,approved_note,reply_to)
 VALUES(selected,d.request_id,d.body,d.reply_to) RETURNING * INTO h;
 UPDATE app.direct_handoff_drafts SET handoff_id=h.id WHERE id=d.id;
 RETURN jsonb_build_object('id',h.id);
END; $$;
REVOKE ALL ON FUNCTION app.control_handoff_drafts(),app.control_approve_handoff_draft(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.control_handoff_drafts(),app.control_approve_handoff_draft(uuid,text) TO context_control;

-- Only decorate rows already selected by the ordinary live inbox authorization.
ALTER FUNCTION app.direct_handoff_read(uuid,text,uuid) RENAME TO direct_handoff_read_base;
REVOKE ALL ON FUNCTION app.direct_handoff_read_base(uuid,text,uuid) FROM context_app;
CREATE FUNCTION app.direct_handoff_read(credential uuid, mode text, before_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb:=app.direct_handoff_read_base(credential,mode,before_id);
BEGIN
 IF result IS NULL THEN RETURN result; END IF;
 IF mode='pending' AND result->>'pending'='true' THEN
  RETURN result||coalesce((
   SELECT jsonb_build_object('reply',h.reply_to IS NOT NULL AND c.subject_id=r.recipient_id)
   FROM app.live_direct_handoff_routes(credential,false) r
   JOIN app.direct_handoffs h ON h.route_id=r.id
   JOIN app.organization_credentials c ON c.id=credential
   WHERE h.created_at>clock_timestamp()-interval '30 days'
   AND h.version>CASE WHEN c.subject_id=r.sender_id THEN h.sender_seen ELSE h.recipient_seen END
   ORDER BY h.updated_at DESC,h.id DESC LIMIT 1
  ),'{}'::jsonb);
 END IF;
 IF mode<>'inbox' THEN RETURN result; END IF;
 RETURN jsonb_set(result,'{handoffs}',coalesce((
 SELECT jsonb_agg(CASE WHEN h.approved_note IS NULL THEN e.item
 ELSE e.item||jsonb_build_object('request',h.approved_note,'template','Teammate message')
 || CASE WHEN h.reply_to IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('reply_to',h.reply_to) END END ORDER BY e.ordinality)
 FROM jsonb_array_elements(result->'handoffs') WITH ORDINALITY e(item,ordinality)
 LEFT JOIN app.direct_handoffs h ON h.id=(e.item->>'id')::uuid
 ),'[]'::jsonb));
END; $$;
REVOKE ALL ON FUNCTION app.direct_handoff_read(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_read(uuid,text,uuid) TO context_app;

CREATE FUNCTION app.health_ready_072() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_069() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='072_direct_handoff_notes');
$$;
REVOKE ALL ON FUNCTION app.health_ready_072() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_072() TO context_app;
