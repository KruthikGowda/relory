-- Operator-provisioned standing routes for notes authored in the browser.
-- Agent credentials can open a composer, and never submit its text.
CREATE TABLE app.direct_compose_routes (
 route_id uuid PRIMARY KEY REFERENCES app.direct_handoff_routes(id) ON DELETE CASCADE
);
CREATE TABLE app.direct_compose_intents (
 digest text PRIMARY KEY CHECK(length(digest)=64),
 route_id uuid NOT NULL REFERENCES app.direct_compose_routes(route_id) ON DELETE CASCADE,
 credential_id uuid NOT NULL REFERENCES app.organization_credentials(id),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '10 minutes',
 handoff_id uuid REFERENCES app.direct_handoffs(id) ON DELETE CASCADE
);
CREATE INDEX direct_compose_intents_credential ON app.direct_compose_intents(credential_id,expires_at);
ALTER TABLE app.direct_handoffs ADD COLUMN compose_body text
 CHECK(compose_body IS NULL OR octet_length(compose_body) BETWEEN 1 AND 8000);
REVOKE ALL ON app.direct_compose_routes,app.direct_compose_intents FROM PUBLIC,context_app,context_worker,context_control;

CREATE FUNCTION app.direct_compose_available(credential uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS (
  SELECT 1 FROM app.live_direct_handoff_routes(credential,true) r
  JOIN app.direct_compose_routes allowed ON allowed.route_id=r.id
  JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
  WHERE cardinality(r.update_environments)>0
 );
$$;

CREATE FUNCTION app.open_direct_compose(credential uuid, requested_route uuid, token_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route uuid; deadline timestamptz;
BEGIN
 IF token_digest IS NULL OR token_digest!~'^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(credential::text,75));
 SELECT r.id INTO route FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.direct_compose_routes allowed ON allowed.route_id=r.id
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=requested_route AND cardinality(r.update_environments)>0;
 IF route IS NULL THEN RETURN NULL; END IF;
 DELETE FROM app.direct_compose_intents WHERE credential_id=credential AND expires_at<=clock_timestamp();
 IF (SELECT count(*) FROM app.direct_compose_intents WHERE credential_id=credential AND handoff_id IS NULL)>=8
 THEN RETURN jsonb_build_object('capacity',true); END IF;
 INSERT INTO app.direct_compose_intents(digest,route_id,credential_id)
 VALUES(token_digest,route,credential) RETURNING expires_at INTO deadline;
 RETURN jsonb_build_object('expires_at',deadline);
END; $$;

CREATE FUNCTION app.control_direct_compose(token_digest text, message text, redacted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE intent app.direct_compose_intents; route app.direct_handoff_routes;
 recipient text; sender text; sent uuid; flags text[]:='{}';
BEGIN
 SELECT i.* INTO intent FROM app.direct_compose_intents i
 JOIN app.direct_handoff_routes r ON r.id=i.route_id
 WHERE i.digest=token_digest AND i.expires_at>clock_timestamp()
 AND r.organization_id=app.control_organization() FOR UPDATE OF i;
 IF intent.digest IS NULL THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(intent.route_id::text,67));
 SELECT r.* INTO route FROM app.live_direct_handoff_routes(intent.credential_id,true) r
 JOIN app.organization_credentials c ON c.id=intent.credential_id AND c.subject_id=r.sender_id
 JOIN app.direct_compose_routes allowed ON allowed.route_id=r.id
 WHERE r.id=intent.route_id AND cardinality(r.update_environments)>0;
 IF route.id IS NULL THEN RETURN NULL; END IF;
 IF intent.handoff_id IS NOT NULL THEN
  RETURN jsonb_build_object('id',intent.handoff_id,'stage','sent');
 END IF;
 IF message IS NULL THEN
  SELECT coalesce(display_name,username) INTO recipient FROM app.operator_subject_profiles
   WHERE organization_id=route.organization_id AND subject_id=route.recipient_id;
  SELECT coalesce(display_name,username) INTO sender FROM app.operator_subject_profiles
   WHERE organization_id=route.organization_id AND subject_id=route.sender_id;
  IF recipient IS NULL OR sender IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('recipient',recipient,'sender',sender,'expires_at',intent.expires_at);
 END IF;
 IF octet_length(message) NOT BETWEEN 1 AND 8000 OR length(trim(message))=0 OR redacted IS NULL
 THEN RETURN jsonb_build_object('invalid',true); END IF;
 IF redacted THEN flags:=array_append(flags,'sensitive_details_withheld'); END IF;
 IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=route.id)>=64 THEN
  DELETE FROM app.direct_handoffs WHERE route_id=route.id AND created_at<=clock_timestamp()-interval '30 days';
  IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=route.id)>=64 THEN
   RETURN jsonb_build_object('capacity',true);
  END IF;
 END IF;
 INSERT INTO app.direct_handoffs(route_id,request_id,compose_body,request_flags)
 VALUES(route.id,gen_random_uuid(),message,flags) RETURNING id INTO sent;
 UPDATE app.direct_compose_intents SET handoff_id=sent WHERE digest=token_digest;
 RETURN jsonb_build_object('id',sent,'stage','sent');
END; $$;

REVOKE ALL ON FUNCTION app.direct_compose_available(uuid),app.open_direct_compose(uuid,uuid,text),
 app.control_direct_compose(text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_compose_available(uuid),app.open_direct_compose(uuid,uuid,text) TO context_app;
GRANT EXECUTE ON FUNCTION app.control_direct_compose(text,text,boolean) TO context_control;

ALTER FUNCTION app.direct_handoff_read(uuid,text,uuid) RENAME TO direct_handoff_read_with_documents;
REVOKE ALL ON FUNCTION app.direct_handoff_read_with_documents(uuid,text,uuid) FROM context_app;
CREATE FUNCTION app.direct_handoff_read(credential uuid, mode text, before_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb:=app.direct_handoff_read_with_documents(credential,mode,before_id);
BEGIN
 IF result IS NULL OR mode<>'inbox' THEN RETURN result; END IF;
 RETURN jsonb_set(result,'{handoffs}',coalesce((
  SELECT jsonb_agg(CASE WHEN h.compose_body IS NULL THEN e.item ELSE
   e.item||jsonb_build_object('request',h.compose_body,'template','Direct compose','provenance','operator_browser_composition')
   END ORDER BY e.ordinality)
  FROM jsonb_array_elements(result->'handoffs') WITH ORDINALITY e(item,ordinality)
  LEFT JOIN app.direct_handoffs h ON h.id=(e.item->>'id')::uuid
 ),'[]'::jsonb));
END; $$;
REVOKE ALL ON FUNCTION app.direct_handoff_read(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_read(uuid,text,uuid) TO context_app;

CREATE FUNCTION app.health_ready_075() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_074() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='075_direct_compose');
$$;
REVOKE ALL ON FUNCTION app.health_ready_075() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_075() TO context_app;
