-- New deliveries alone can create a temporary project grant. Retrying a
-- receipt never extends or recreates access.
CREATE FUNCTION app.grant_on_handoff_delivery() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE project uuid;
BEGIN
 SELECT source_project_id INTO project FROM app.direct_handoff_routes
 WHERE id=NEW.route_id AND NOT default_coordination;
 IF project IS NOT NULL THEN PERFORM app.grant_handoff_access(NEW.id,project); END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION app.grant_on_handoff_delivery() FROM PUBLIC;
CREATE TRIGGER grant_on_handoff_delivery AFTER INSERT ON app.direct_handoffs
 FOR EACH ROW EXECUTE FUNCTION app.grant_on_handoff_delivery();

ALTER TABLE app.direct_handoffs
 ADD COLUMN delivery_project_id uuid REFERENCES app.projects(id),
 ADD COLUMN delivery_note text CHECK(delivery_note IS NULL OR
  (octet_length(delivery_note) BETWEEN 1 AND 1000 AND delivery_note !~ '[[:cntrl:]]')),
 ADD COLUMN delivery_memory_id uuid,
 ADD COLUMN delivery_memory_version integer,
 ADD COLUMN delivery_reference_requested boolean NOT NULL DEFAULT false,
 ADD COLUMN delivery_input_digest bytea,
 ADD CHECK ((delivery_memory_id IS NULL)=(delivery_memory_version IS NULL)),
 ADD CHECK (delivery_memory_version IS NULL OR delivery_memory_version>0);

-- A selected project must be an actual, current sender membership. A temporary
-- handoff reader cannot grant access onward.
CREATE FUNCTION app.handoff_sender_project(credential uuid,route app.direct_handoff_routes,project uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.organization_credential_live(credential,'work:write')
 AND EXISTS(SELECT 1 FROM app.organization_credentials c
  JOIN app.memberships m ON m.organization_id=c.organization_id AND m.subject_id=c.subject_id
  JOIN app.projects p ON p.organization_id=m.organization_id AND p.id=m.project_id
  WHERE c.id=credential AND c.organization_id=route.organization_id AND c.subject_id=route.sender_id
   AND p.id=project AND m.role IN ('contributor','maintainer')
   AND app.workspace_access(p.id,c.subject_id) AND app.project_recovery_ready(p.id));
$$;
REVOKE ALL ON FUNCTION app.handoff_sender_project(uuid,app.direct_handoff_routes,uuid) FROM PUBLIC;

CREATE FUNCTION app.send_project_handoff(credential uuid,requested_route uuid,nonce uuid,stream uuid,
 kind text,payload jsonb,parent uuid,project uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route app.direct_handoff_routes; prior app.direct_handoffs; result jsonb;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended(requested_route::text,67));
 SELECT r.* INTO route FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=requested_route;
 IF route.id IS NULL OR kind NOT IN ('status','coordination') THEN RETURN NULL; END IF;
 IF NOT route.default_coordination THEN
  IF route.source_project_id IS DISTINCT FROM project THEN RETURN jsonb_build_object('invalid',true); END IF;
  RETURN app.send_workstream_handoff(credential,requested_route,nonce,stream,kind,payload,parent);
 END IF;
 IF stream IS NOT NULL OR parent IS NOT NULL OR NOT app.handoff_sender_project(credential,route,project)
 THEN RETURN jsonb_build_object('invalid',true); END IF;
 SELECT * INTO prior FROM app.direct_handoffs WHERE route_id=route.id AND request_id=nonce;
 IF prior.id IS NOT NULL AND prior.delivery_project_id IS DISTINCT FROM project
 THEN RETURN jsonb_build_object('conflict',true); END IF;
 result:=app.send_workstream_handoff(credential,requested_route,nonce,NULL,kind,payload,NULL);
 IF prior.id IS NULL AND result?'id' THEN
  UPDATE app.direct_handoffs SET delivery_project_id=project WHERE id=(result->>'id')::uuid;
  PERFORM app.grant_handoff_access((result->>'id')::uuid,project);
 END IF;
 RETURN result;
END; $$;
REVOKE ALL ON FUNCTION app.send_project_handoff(uuid,uuid,uuid,uuid,text,jsonb,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.send_project_handoff(uuid,uuid,uuid,uuid,text,jsonb,uuid,uuid) TO context_app;

-- The reference contains identifiers only. Source-lineage material and
-- restricted records never enter this coordination channel.
CREATE FUNCTION app.handoff_memory_reference(project uuid,record_id uuid,version_id integer)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM app.records r JOIN app.record_versions v
  ON v.record_id=r.id AND v.version=r.current_version AND v.project_id=r.project_id
  WHERE r.project_id=$1 AND r.id=$2 AND r.current_version=$3
   AND r.audience='project' AND r.state IN ('proposed','accepted') AND v.state IN ('proposed','accepted')
   AND NOT r.restricted AND r.expires_at>statement_timestamp()
   AND v.valid_from<=statement_timestamp() AND (v.valid_until IS NULL OR v.valid_until>statement_timestamp())
   AND NOT EXISTS(SELECT 1 FROM app.source_record_lineage l WHERE l.record_id=r.id));
$$;
REVOKE ALL ON FUNCTION app.handoff_memory_reference(uuid,uuid,integer) FROM PUBLIC;

CREATE FUNCTION app.send_project_coordination_note(credential uuid,requested_route uuid,nonce uuid,
 project uuid,note text,memory_id uuid,memory_version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route app.direct_handoff_routes; prior app.direct_handoffs; h app.direct_handoffs;
 digest bytea; granted boolean;
BEGIN
 IF nonce IS NULL OR (note IS NULL AND memory_id IS NULL) OR
  (note IS NOT NULL AND (octet_length(note) NOT BETWEEN 1 AND 1000 OR note~'[[:cntrl:]]' OR length(trim(note))=0))
  OR (memory_id IS NULL)<>(memory_version IS NULL) OR memory_version<1 THEN
  RETURN jsonb_build_object('invalid',true);
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(requested_route::text,67));
 SELECT r.* INTO route FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=requested_route;
 IF route.id IS NULL OR (project IS NULL AND memory_id IS NOT NULL) THEN RETURN NULL; END IF;
 -- Named routes require the sender to select the matching project for custom notes.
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
REVOKE ALL ON FUNCTION app.send_project_coordination_note(uuid,uuid,uuid,uuid,text,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.send_project_coordination_note(uuid,uuid,uuid,uuid,text,uuid,integer) TO context_app;

-- A reference is checked again on every inbox read, including after revocation.
ALTER FUNCTION app.direct_handoff_read(uuid,text,uuid) RENAME TO direct_handoff_read_without_delivery;
REVOKE ALL ON FUNCTION app.direct_handoff_read_without_delivery(uuid,text,uuid) FROM PUBLIC,context_app;
CREATE FUNCTION app.direct_handoff_read(credential uuid,mode text,before_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb:=app.direct_handoff_read_without_delivery(credential,mode,before_id); person uuid;
BEGIN
 IF result IS NULL THEN RETURN result; END IF;
 IF mode='templates' THEN
  RETURN jsonb_set(result,'{templates}',coalesce((
   SELECT jsonb_agg(e.item || CASE WHEN r.default_coordination
    THEN jsonb_build_object('default_coordination',true) ELSE '{}'::jsonb END ORDER BY e.ordinality)
   FROM jsonb_array_elements(result->'templates') WITH ORDINALITY e(item,ordinality)
   JOIN app.direct_handoff_routes r ON r.id=(e.item->>'template_id')::uuid
  ),'[]'::jsonb));
 END IF;
 IF mode<>'inbox' THEN RETURN result; END IF;
 SELECT subject_id INTO person FROM app.organization_credentials WHERE id=credential;
 RETURN jsonb_set(result,'{handoffs}',coalesce((
  SELECT jsonb_agg(e.item ||
   CASE WHEN coalesce(h.delivery_project_id,r.source_project_id) IS NOT NULL
    AND app.effective_project_role(coalesce(h.delivery_project_id,r.source_project_id),person) IS NOT NULL
    AND app.project_recovery_ready(coalesce(h.delivery_project_id,r.source_project_id))
   THEN jsonb_build_object('project_id',coalesce(h.delivery_project_id,r.source_project_id)) ELSE '{}'::jsonb END ||
   CASE WHEN h.delivery_note IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('coordination_note',h.delivery_note) END ||
   CASE WHEN NOT h.delivery_reference_requested THEN '{}'::jsonb
    WHEN h.delivery_memory_id IS NOT NULL AND app.effective_project_role(h.delivery_project_id,person) IS NOT NULL
     AND app.handoff_memory_reference(h.delivery_project_id,h.delivery_memory_id,h.delivery_memory_version)
    THEN jsonb_build_object('memory_reference',jsonb_build_object('id',h.delivery_memory_id,'version',h.delivery_memory_version))
    ELSE jsonb_build_object('reference_withheld',true) END ORDER BY e.ordinality)
  FROM jsonb_array_elements(result->'handoffs') WITH ORDINALITY e(item,ordinality)
  JOIN app.direct_handoffs h ON h.id=(e.item->>'id')::uuid
  JOIN app.direct_handoff_routes r ON r.id=h.route_id
 ),'[]'::jsonb));
END; $$;
REVOKE ALL ON FUNCTION app.direct_handoff_read(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_read(uuid,text,uuid) TO context_app;

CREATE FUNCTION app.health_ready_089() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_088() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='089_handoff_delivery');
$$;
REVOKE ALL ON FUNCTION app.health_ready_089() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_089() TO context_app;
