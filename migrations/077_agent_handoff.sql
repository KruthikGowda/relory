-- Named handoffs select existing text by reference. Both participants must
-- already have current access before an accepted source can supply its wording.
CREATE OR REPLACE FUNCTION app.handoff_document_parts(sections jsonb, route app.direct_handoff_routes)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_agg(
  CASE WHEN v.record_id IS NOT NULL THEN jsonb_build_object('source_body',v.content,
    'record_id',v.record_id,'version',v.version)
   WHEN f.id IS NOT NULL THEN jsonb_build_object('body',f.body)
  ELSE jsonb_build_object('redacted',coalesce(s.part->>'redacted','unverified_access')) END
  ORDER BY s.position)
 FROM jsonb_array_elements(sections) WITH ORDINALITY s(part,position)
 LEFT JOIN app.ticket_thread_facts f ON f.id=(s.part->>'fact_id')::uuid
  AND EXISTS (
   SELECT 1 FROM app.ticket_threads t WHERE t.id=f.thread_id AND t.sealed AND NOT t.disabled
   AND t.organization_id=route.organization_id
   AND 2=(SELECT count(*) FROM app.ticket_thread_active_members(t.id) m
     WHERE m.subject_id IN (route.sender_id,route.recipient_id))
  )
 LEFT JOIN app.record_versions v ON v.record_id=(s.part->>'record_id')::uuid
  AND v.version=(s.part->>'version')::integer AND v.organization_id=route.organization_id
  AND v.state='accepted' AND app.handoff_verified_source(route,v.record_id,v.version);
$$;
REVOKE ALL ON FUNCTION app.handoff_document_parts(jsonb,app.direct_handoff_routes) FROM PUBLIC;

CREATE FUNCTION app.send_handoff_parts(credential uuid,requested_route uuid,nonce uuid,sections jsonb,parent uuid,require_shared_text boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route app.direct_handoff_routes; item app.direct_handoffs; digest bytea; accepted jsonb; parts jsonb;
BEGIN
 IF nonce IS NULL OR sections IS NULL OR jsonb_typeof(sections)<>'array' THEN
  RETURN jsonb_build_object('invalid',true);
 END IF;
 IF jsonb_array_length(sections) NOT BETWEEN 1 AND 11 OR EXISTS (
  SELECT 1 FROM jsonb_array_elements(sections) p
  WHERE NOT coalesce(
   p=jsonb_build_object('fact_id',p->>'fact_id') AND (p->>'fact_id')~'^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$'
   OR p=jsonb_build_object('record_id',p->>'record_id','version',p->'version')
      AND jsonb_typeof(p->'version')='number' AND (p->>'version')~'^[1-9][0-9]{0,5}$'
      AND (p->>'record_id')~'^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$'
   OR p=jsonb_build_object('redacted',p->>'redacted') AND
      (p->>'redacted') IN ('private_artifact','sensitive_content','unverified_access'), false)
 ) THEN RETURN jsonb_build_object('invalid',true); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(requested_route::text,67));
 SELECT r.* INTO route FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=requested_route AND cardinality(r.update_environments)>0;
 IF route.id IS NULL OR (parent IS NOT NULL AND NOT app.live_handoff_reply_target(credential,route.id,parent))
 THEN RETURN NULL; END IF;
 digest:=sha256(convert_to(sections::text,'UTF8'));
 SELECT * INTO item FROM app.direct_handoffs WHERE route_id=route.id AND request_id=nonce;
 IF FOUND THEN
  IF item.created_at<=clock_timestamp()-interval '30 days' THEN RETURN jsonb_build_object('expired',true); END IF;
  IF item.document_input_digest IS DISTINCT FROM digest OR item.reply_to IS DISTINCT FROM parent
  THEN RETURN jsonb_build_object('conflict',true); END IF;
 ELSE
  parts:=app.handoff_document_parts(sections,route);
  IF require_shared_text AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(parts) part WHERE part?'body' OR part?'source_body')
  THEN RETURN jsonb_build_object('needs_authorized_source',true); END IF;
  IF (SELECT sum(octet_length(coalesce(part->>'body',part->>'source_body','[redacted]'))+2)-2
      FROM jsonb_array_elements(parts) part)>8000
  THEN RETURN jsonb_build_object('too_large',true); END IF;
  IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=route.id)>=64 THEN
   DELETE FROM app.direct_handoffs WHERE route_id=route.id AND created_at<=clock_timestamp()-interval '30 days';
   IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=route.id)>=64
   THEN RETURN jsonb_build_object('capacity',true); END IF;
  END IF;
  -- Unknown or unauthorized references become permanent markers. Later
  -- access grants cannot fill in something deliberately omitted at send time.
  SELECT jsonb_agg(CASE WHEN resolved.part?'redacted' THEN resolved.part ELSE original.part END ORDER BY original.position)
  INTO accepted
  FROM jsonb_array_elements(sections) WITH ORDINALITY original(part,position)
  JOIN jsonb_array_elements(parts)
   WITH ORDINALITY resolved(part,position) USING(position);
  INSERT INTO app.direct_handoffs(route_id,request_id,document_sections,document_input_digest,reply_to)
  VALUES(route.id,nonce,accepted,digest,parent) RETURNING * INTO item;
 END IF;
 RETURN jsonb_build_object('id',item.id,'stage',item.stage,'version',item.version,
  'document_parts',app.handoff_document_parts(item.document_sections,route));
END; $$;
REVOKE ALL ON FUNCTION app.send_handoff_parts(uuid,uuid,uuid,jsonb,uuid,boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.send_handoff_document(credential uuid,requested_route uuid,nonce uuid,sections jsonb,parent uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.send_handoff_parts(credential,requested_route,nonce,sections,parent,false);
$$;
CREATE FUNCTION app.send_agent_handoff(credential uuid,requested_route uuid,nonce uuid,sections jsonb,parent uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.send_handoff_parts(credential,requested_route,nonce,sections,parent,true);
$$;
REVOKE ALL ON FUNCTION app.send_agent_handoff(uuid,uuid,uuid,jsonb,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.send_agent_handoff(uuid,uuid,uuid,jsonb,uuid) TO context_app;

CREATE FUNCTION app.health_ready_077() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_076() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='077_agent_handoff');
$$;
REVOKE ALL ON FUNCTION app.health_ready_077() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_077() TO context_app;
