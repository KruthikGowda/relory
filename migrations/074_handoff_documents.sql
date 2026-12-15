-- Store references to already approved source text rather than a copy. Every
-- inbox read repeats the source-audience check, including after revocation.
ALTER TABLE app.direct_handoffs ADD COLUMN document_sections jsonb,
 ADD COLUMN document_input_digest bytea,
 ADD CHECK ((document_sections IS NULL AND document_input_digest IS NULL) OR
  (document_sections IS NOT NULL AND document_input_digest IS NOT NULL AND octet_length(document_input_digest)=32));

CREATE FUNCTION app.handoff_document_parts(sections jsonb, route app.direct_handoff_routes)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_agg(
  CASE WHEN f.id IS NOT NULL THEN jsonb_build_object('body',f.body)
  ELSE jsonb_build_object('redacted',coalesce(s.part->>'redacted','unverified_access')) END
  ORDER BY s.position)
 FROM jsonb_array_elements(sections) WITH ORDINALITY s(part,position)
 LEFT JOIN app.ticket_thread_facts f ON f.id=(s.part->>'fact_id')::uuid
  AND EXISTS (
   SELECT 1 FROM app.ticket_threads t WHERE t.id=f.thread_id AND t.sealed AND NOT t.disabled
   AND t.organization_id=route.organization_id
   AND 2=(SELECT count(*) FROM app.ticket_thread_active_members(t.id) m
     WHERE m.subject_id IN (route.sender_id,route.recipient_id))
  );
$$;
REVOKE ALL ON FUNCTION app.handoff_document_parts(jsonb,app.direct_handoff_routes) FROM PUBLIC;

CREATE FUNCTION app.send_handoff_document(credential uuid, requested_route uuid, nonce uuid, sections jsonb, parent uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route app.direct_handoff_routes; item app.direct_handoffs; digest bytea; accepted jsonb;
BEGIN
 IF nonce IS NULL OR sections IS NULL OR jsonb_typeof(sections)<>'array' THEN
  RETURN jsonb_build_object('invalid',true);
 END IF;
 IF jsonb_array_length(sections) NOT BETWEEN 1 AND 11 OR EXISTS (
  SELECT 1 FROM jsonb_array_elements(sections) p
  WHERE NOT coalesce(
   p=jsonb_build_object('fact_id',p->>'fact_id') AND (p->>'fact_id')~'^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$'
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
  JOIN jsonb_array_elements(app.handoff_document_parts(sections,route))
   WITH ORDINALITY resolved(part,position) USING(position);
  INSERT INTO app.direct_handoffs(route_id,request_id,document_sections,document_input_digest,reply_to)
  VALUES(route.id,nonce,accepted,digest,parent) RETURNING * INTO item;
 END IF;
 RETURN jsonb_build_object('id',item.id,'stage',item.stage,'version',item.version,
  'document_parts',app.handoff_document_parts(item.document_sections,route));
END; $$;
REVOKE ALL ON FUNCTION app.send_handoff_document(uuid,uuid,uuid,jsonb,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.send_handoff_document(uuid,uuid,uuid,jsonb,uuid) TO context_app;

ALTER FUNCTION app.direct_handoff_read(uuid,text,uuid) RENAME TO direct_handoff_read_with_flags;
REVOKE ALL ON FUNCTION app.direct_handoff_read_with_flags(uuid,text,uuid) FROM context_app;
CREATE FUNCTION app.direct_handoff_read(credential uuid, mode text, before_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb:=app.direct_handoff_read_with_flags(credential,mode,before_id);
BEGIN
 IF result IS NULL OR mode<>'inbox' THEN RETURN result; END IF;
 RETURN jsonb_set(result,'{handoffs}',coalesce((
  SELECT jsonb_agg(CASE WHEN h.document_sections IS NULL THEN e.item ELSE
   (e.item-'request')||jsonb_build_object('template','Teammate document',
    'document_parts',app.handoff_document_parts(h.document_sections,r))
    ||CASE WHEN h.reply_to IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('reply_to',h.reply_to) END
   END ORDER BY e.ordinality)
  FROM jsonb_array_elements(result->'handoffs') WITH ORDINALITY e(item,ordinality)
  LEFT JOIN app.direct_handoffs h ON h.id=(e.item->>'id')::uuid
  LEFT JOIN app.direct_handoff_routes r ON r.id=h.route_id
 ),'[]'::jsonb));
END; $$;
REVOKE ALL ON FUNCTION app.direct_handoff_read(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_read(uuid,text,uuid) TO context_app;

CREATE FUNCTION app.health_ready_074() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_073() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='074_handoff_documents');
$$;
REVOKE ALL ON FUNCTION app.health_ready_074() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_074() TO context_app;
