-- Direct individual coordination notes may carry a longer, multiline handoff.
-- Legacy drafts and source-backed documents retain their existing limits.
ALTER TABLE app.direct_handoffs
  DROP CONSTRAINT IF EXISTS direct_handoffs_delivery_note_check;
ALTER TABLE app.direct_handoffs
  ADD CONSTRAINT direct_handoffs_delivery_note_check CHECK (
    delivery_note IS NULL OR (
      octet_length(delivery_note) BETWEEN 1 AND 32000
      AND translate(delivery_note, chr(9)||chr(10)||chr(13), '') !~ '[[:cntrl:]]'
    )
  );

-- Preserve the established function signature and every authorization,
-- temporary-access and idempotency gate; only widen note validation.
CREATE OR REPLACE FUNCTION app.send_project_coordination_note(credential uuid,requested_route uuid,nonce uuid,
 project uuid,note text,memory_id uuid,memory_version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route app.direct_handoff_routes; prior app.direct_handoffs; h app.direct_handoffs;
 digest bytea; granted boolean;
BEGIN
 IF nonce IS NULL OR (note IS NULL AND memory_id IS NULL) OR
  (note IS NOT NULL AND (octet_length(note) NOT BETWEEN 1 AND 32000
   OR translate(note,chr(9)||chr(10)||chr(13),'') ~ '[[:cntrl:]]'
   OR length(trim(note))=0))
  OR (memory_id IS NULL)<>(memory_version IS NULL) OR memory_version<1 THEN
  RETURN jsonb_build_object('invalid',true);
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(requested_route::text,67));
 SELECT r.* INTO route FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=requested_route;
 IF route.id IS NULL OR (project IS NULL AND memory_id IS NOT NULL) THEN RETURN NULL; END IF;
 IF NOT route.default_coordination AND route.source_project_id IS DISTINCT FROM project THEN RETURN NULL; END IF;
 IF project IS NOT NULL AND NOT app.handoff_sender_project(credential,route,project) THEN RETURN NULL; END IF;
 digest:=sha256(convert_to(jsonb_build_array(project,note,memory_id,memory_version)::text,'UTF8'));
 SELECT * INTO prior FROM app.direct_handoffs WHERE route_id=route.id AND request_id=nonce;
 IF prior.id IS NOT NULL THEN
  IF prior.created_at<=clock_timestamp()-interval '30 days' THEN RETURN jsonb_build_object('expired',true); END IF;
  IF prior.delivery_input_digest IS DISTINCT FROM digest THEN RETURN jsonb_build_object('conflict',true); END IF;
  h:=prior;
 ELSE
  IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=route.id)>=64 THEN
   DELETE FROM app.direct_handoffs WHERE route_id=route.id AND created_at<=clock_timestamp()-interval '30 days';
   IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=route.id)>=64 THEN RETURN jsonb_build_object('capacity',true); END IF;
  END IF;
  INSERT INTO app.direct_handoffs(route_id,request_id,delivery_project_id,delivery_note,
   delivery_reference_requested,delivery_input_digest)
  VALUES(route.id,nonce,project,note,memory_id IS NOT NULL,digest) RETURNING * INTO h;
  IF project IS NULL THEN granted:=false;
  ELSIF route.default_coordination THEN granted:=app.grant_handoff_access(h.id,project);
  ELSE granted:=app.effective_project_role(project,route.recipient_id) IS NOT NULL; END IF;
  IF granted AND memory_id IS NOT NULL AND app.handoff_memory_reference(project,memory_id,memory_version)
   AND app.effective_project_role(project,route.recipient_id) IS NOT NULL THEN
   UPDATE app.direct_handoffs SET delivery_memory_id=memory_id,delivery_memory_version=memory_version
    WHERE id=h.id RETURNING * INTO h;
  END IF;
 END IF;
 RETURN jsonb_strip_nulls(jsonb_build_object('id',h.id,'stage',h.stage,'version',h.version,
  'reference_withheld',CASE WHEN h.delivery_reference_requested AND h.delivery_memory_id IS NULL THEN true END));
END; $$;

-- Keep a migration health gate consistent with the prior handoff slices.
CREATE FUNCTION app.health_ready_091() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_090() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='091_long_direct_handoffs');
$$;
REVOKE ALL ON FUNCTION app.health_ready_091() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_091() TO context_app;
