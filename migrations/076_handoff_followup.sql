-- Access inquiries contain only a position and a disposition. The original
-- withheld value is never retained for use by this workflow.
CREATE TABLE app.handoff_access_inquiries (
 handoff_id uuid NOT NULL REFERENCES app.direct_handoffs(id) ON DELETE CASCADE,
 section integer NOT NULL CHECK(section BETWEEN 1 AND 64),
 state text NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','declined','shared_via_authorized_source')),
 PRIMARY KEY(handoff_id,section)
);
CREATE TABLE app.handoff_owners (
 handoff_id uuid PRIMARY KEY REFERENCES app.direct_handoffs(id) ON DELETE CASCADE,
 subject_id uuid NOT NULL REFERENCES app.subjects(id)
);
-- Observers are assigned by the deployment owner to one thread. They cannot
-- read the thread text, assign work, or make sharing decisions on its behalf.
CREATE TABLE app.handoff_observers (
 handoff_id uuid NOT NULL REFERENCES app.direct_handoffs(id) ON DELETE CASCADE,
 subject_id uuid NOT NULL REFERENCES app.subjects(id),
 PRIMARY KEY(handoff_id,subject_id)
);
REVOKE ALL ON app.handoff_access_inquiries,app.handoff_owners,app.handoff_observers
 FROM PUBLIC,context_app,context_worker,context_control;

CREATE FUNCTION app.handoff_root(message uuid) RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH RECURSIVE upstream(id,reply_to) AS (
  SELECT h.id,h.reply_to FROM app.direct_handoffs h WHERE h.id=message
  UNION
  SELECT h.id,h.reply_to FROM app.direct_handoffs h JOIN upstream u ON u.reply_to=h.id
 )
 SELECT id FROM upstream WHERE reply_to IS NULL LIMIT 1;
$$;

CREATE FUNCTION app.handoff_observed(credential uuid, thread uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS (
  SELECT 1 FROM app.handoff_observers o JOIN app.direct_handoffs h ON h.id=o.handoff_id
  JOIN app.direct_handoff_routes r ON r.id=h.route_id
  JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=o.subject_id AND c.organization_id=r.organization_id
  JOIN app.memberships m ON m.organization_id=r.organization_id AND m.project_id=r.destination_project_id
   AND m.subject_id=o.subject_id AND m.role='maintainer'
  WHERE h.id=thread AND app.organization_credential_live(c.id,'context:read')
   AND EXISTS (SELECT 1 FROM app.organization_credentials participant
     CROSS JOIN LATERAL app.live_direct_handoff_routes(participant.id,false) visible
     WHERE participant.organization_id=r.organization_id AND participant.subject_id=r.sender_id AND visible.id=r.id)
 );
$$;

-- Only a standing route that explicitly permits the requested environment is
-- eligible for an update. Exact names beat first names, and neither resolves
-- across two people or two project pairs.
CREATE FUNCTION app.resolve_handoff_recipient(credential uuid, who text, environment text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH matches AS (
  SELECT r.id,r.recipient_id,p.display_name,r.update_environments,
   CASE WHEN lower(p.display_name)=lower(who) OR lower(p.username)=lower(who) THEN 0 ELSE 1 END AS rank
  FROM app.live_direct_handoff_routes(credential,true) r
  JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
  JOIN app.operator_subject_profiles p ON p.organization_id=r.organization_id AND p.subject_id=r.recipient_id
  WHERE cardinality(r.update_environments)>0
   AND lower(who) IN(lower(p.display_name),lower(p.username),lower(split_part(p.display_name,' ',1)))
 ), named AS (SELECT * FROM matches WHERE rank=(SELECT min(rank) FROM matches)),
 eligible AS (SELECT * FROM named WHERE environment IS NULL OR environment=ANY(update_environments))
 SELECT CASE WHEN (SELECT count(DISTINCT recipient_id) FROM named)>1 OR count(*)>1
      THEN jsonb_build_object('ambiguous',true)
    ELSE (jsonb_agg(jsonb_build_object('template_id',id,'recipient',display_name)))->0 END FROM eligible;
$$;

-- Optional source attachments require current access for both people to the
-- same accepted GitLab-backed record. A ticket or a new access grant is unnecessary.
CREATE FUNCTION app.handoff_verified_source(route app.direct_handoff_routes,record_id uuid,version_id integer)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS (
  SELECT 1 FROM app.records r JOIN app.source_record_lineage l
   ON l.organization_id=r.organization_id AND l.project_id=r.project_id AND l.record_id=r.id
  JOIN app.source_registry s ON s.id=l.source_id AND s.organization_id=r.organization_id AND s.project_id=r.project_id
  WHERE r.id=$2 AND r.current_version=$3 AND r.organization_id=route.organization_id
   AND r.state='accepted' AND NOT r.restricted AND r.expires_at>clock_timestamp()
   AND s.source_type='gitlab_project' AND s.state='registered' AND s.all_project_members_authorized
   AND s.gitlab_acl_authorized AND s.gitlab_acl_checked_at>clock_timestamp()-interval '15 minutes'
   AND app.project_recovery_ready(r.project_id)
   AND 2=(SELECT count(DISTINCT membership.subject_id) FROM app.memberships membership
    JOIN app.source_gitlab_subjects mapped ON mapped.source_id=s.id AND mapped.subject_id=membership.subject_id
    WHERE membership.organization_id=r.organization_id AND membership.project_id=r.project_id
     AND membership.subject_id IN(route.sender_id,route.recipient_id))
 );
$$;

ALTER TABLE app.direct_compose_intents ADD COLUMN reply_to uuid REFERENCES app.direct_handoffs(id) ON DELETE CASCADE,
 ADD COLUMN reference_requested boolean NOT NULL DEFAULT false,
 ADD COLUMN reference_record uuid, ADD COLUMN reference_version integer;
CREATE TABLE app.handoff_compose_references (
 handoff_id uuid PRIMARY KEY REFERENCES app.direct_handoffs(id) ON DELETE CASCADE,
 record_id uuid, version integer,
 CHECK ((record_id IS NULL)=(version IS NULL))
);
REVOKE ALL ON app.handoff_compose_references FROM PUBLIC,context_app,context_worker,context_control;

CREATE FUNCTION app.open_direct_compose_thread(credential uuid,requested_route uuid,token_digest text,parent uuid,record_id uuid,version_id integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route app.direct_handoff_routes; result jsonb; verified boolean;
BEGIN
 IF (record_id IS NULL)<>(version_id IS NULL) OR (version_id IS NOT NULL AND version_id<1) THEN RETURN NULL; END IF;
 SELECT * INTO route FROM app.live_direct_handoff_routes(credential,true) r WHERE r.id=requested_route;
 IF route.id IS NULL OR (parent IS NOT NULL AND NOT app.live_handoff_reply_target(credential,requested_route,parent)) THEN
  RETURN NULL;
 END IF;
 result:=app.open_direct_compose(credential,requested_route,token_digest);
 IF result IS NULL OR result?'capacity' THEN RETURN result; END IF;
 verified:=record_id IS NOT NULL AND app.handoff_verified_source(route,record_id,version_id);
 UPDATE app.direct_compose_intents SET reply_to=parent,reference_requested=record_id IS NOT NULL,
  reference_record=CASE WHEN verified THEN record_id END,reference_version=CASE WHEN verified THEN version_id END
 WHERE digest=token_digest;
 RETURN result;
END; $$;

REVOKE ALL ON FUNCTION app.handoff_verified_source(app.direct_handoff_routes,uuid,integer),
 app.open_direct_compose_thread(uuid,uuid,text,uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.open_direct_compose_thread(uuid,uuid,text,uuid,uuid,integer) TO context_app;

CREATE OR REPLACE FUNCTION app.control_direct_compose(token_digest text, message text, redacted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE intent app.direct_compose_intents; route app.direct_handoff_routes;
 recipient text; sender text; sent uuid; share_verified boolean; flags text[]:='{}';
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
 IF route.id IS NULL OR (intent.reply_to IS NOT NULL AND NOT app.live_handoff_reply_target(intent.credential_id,route.id,intent.reply_to))
 THEN RETURN NULL; END IF;
 share_verified:=intent.reference_record IS NOT NULL AND
  app.handoff_verified_source(route,intent.reference_record,intent.reference_version);
 IF intent.handoff_id IS NOT NULL THEN
  RETURN jsonb_build_object('id',intent.handoff_id,'stage','sent');
 END IF;
 IF message IS NULL THEN
  SELECT coalesce(display_name,username) INTO recipient FROM app.operator_subject_profiles
   WHERE organization_id=route.organization_id AND subject_id=route.recipient_id;
  SELECT coalesce(display_name,username) INTO sender FROM app.operator_subject_profiles
   WHERE organization_id=route.organization_id AND subject_id=route.sender_id;
  IF recipient IS NULL OR sender IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('recipient',recipient,'sender',sender,'expires_at',intent.expires_at)
   || CASE WHEN intent.reference_requested THEN jsonb_build_object('verified_reference',share_verified) ELSE '{}'::jsonb END;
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
 INSERT INTO app.direct_handoffs(route_id,request_id,compose_body,request_flags,reply_to)
 VALUES(route.id,gen_random_uuid(),message,flags,intent.reply_to) RETURNING id INTO sent;
 IF intent.reference_requested THEN
  INSERT INTO app.handoff_compose_references VALUES(sent,
    CASE WHEN share_verified THEN intent.reference_record END,
    CASE WHEN share_verified THEN intent.reference_version END);
 END IF;
 UPDATE app.direct_compose_intents SET handoff_id=sent WHERE digest=token_digest;
 RETURN jsonb_build_object('id',sent,'stage','sent');
END; $$;


CREATE FUNCTION app.handoff_progress(credential uuid,message uuid,operation text,section_no integer,disposition text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target app.direct_handoffs; root app.direct_handoffs; newest app.direct_handoffs;
 route app.direct_handoff_routes; base app.direct_handoff_routes; latest_route app.direct_handoff_routes;
 actor uuid; owner uuid; participant boolean; limit_sections integer; requests jsonb;
BEGIN
 SELECT * INTO target FROM app.direct_handoffs WHERE id=message;
 IF target.id IS NULL OR target.created_at<=clock_timestamp()-interval '30 days' THEN RETURN NULL; END IF;
 SELECT c.subject_id INTO actor FROM app.organization_credentials c WHERE c.id=credential;
 SELECT * INTO root FROM app.direct_handoffs WHERE id=app.handoff_root(target.id);
 SELECT * INTO base FROM app.direct_handoff_routes WHERE id=root.route_id;
 SELECT * INTO route FROM app.live_direct_handoff_routes(credential,operation<>'view') r WHERE r.id=target.route_id;
 participant:=route.id IS NOT NULL;
 IF participant AND NOT EXISTS(SELECT 1 FROM app.live_direct_handoff_routes(credential,false) r WHERE r.id=base.id)
 THEN RETURN NULL; END IF;
 IF NOT participant AND (operation<>'view' OR NOT app.handoff_observed(credential,root.id)) THEN RETURN NULL; END IF;
 PERFORM 1 FROM app.direct_handoffs WHERE id=root.id FOR UPDATE;
 SELECT coalesce((SELECT subject_id FROM app.handoff_owners WHERE handoff_id=root.id),base.recipient_id) INTO owner;
 -- Compose redactions are ordered placeholders. Old document messages support
 -- explicit withheld sections through the same numbered workflow.
 limit_sections:=CASE
  WHEN target.compose_body IS NOT NULL THEN least(64,(length(target.compose_body)-length(replace(target.compose_body,'[redacted]','')))/10)
  WHEN participant AND target.document_sections IS NOT NULL THEN (SELECT count(*) FROM jsonb_array_elements(
   app.handoff_document_parts(target.document_sections,route)) p WHERE p?'redacted')
  WHEN 'sensitive_details_withheld'=ANY(target.request_flags) THEN 1
  ELSE 0 END;
 IF participant AND EXISTS(SELECT 1 FROM app.handoff_compose_references f WHERE f.handoff_id=target.id
   AND NOT app.handoff_verified_source(route,f.record_id,f.version))
 THEN limit_sections:=least(64,limit_sections+1); END IF;
 IF operation='assign' THEN
  IF actor NOT IN(base.sender_id,owner) OR disposition NOT IN ('sender','recipient') THEN RETURN NULL; END IF;
  owner:=CASE disposition WHEN 'sender' THEN base.sender_id ELSE base.recipient_id END;
  INSERT INTO app.handoff_owners VALUES(root.id,owner) ON CONFLICT(handoff_id) DO UPDATE SET subject_id=EXCLUDED.subject_id;
 ELSIF operation='request_access' THEN
  IF actor<>route.recipient_id OR section_no IS NULL OR section_no NOT BETWEEN 1 AND limit_sections THEN RETURN NULL; END IF;
  INSERT INTO app.handoff_access_inquiries VALUES(target.id,section_no,'requested') ON CONFLICT DO NOTHING;
  IF FOUND THEN
   UPDATE app.direct_handoffs SET version=version+1,recipient_seen=version+1,updated_at=clock_timestamp() WHERE id=target.id;
  END IF;
 ELSIF operation='close_access' THEN
  IF actor<>route.sender_id OR disposition NOT IN ('declined','shared_via_authorized_source') THEN RETURN NULL; END IF;
  UPDATE app.handoff_access_inquiries SET state=disposition WHERE handoff_id=target.id AND section=section_no AND state='requested';
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE app.direct_handoffs SET version=version+1,sender_seen=version+1,updated_at=clock_timestamp() WHERE id=target.id;
 ELSIF operation<>'view' THEN RETURN NULL;
 END IF;

 WITH RECURSIVE thread(id) AS (
  SELECT root.id
  UNION
  SELECT child.id FROM app.direct_handoffs child JOIN thread parent ON child.reply_to=parent.id
 )
 SELECT h.* INTO newest
 FROM thread t JOIN app.direct_handoffs h ON h.id=t.id
 JOIN app.direct_handoff_routes r ON r.id=h.route_id AND NOT r.disabled
 WHERE h.created_at>clock_timestamp()-interval '30 days'
 ORDER BY h.created_at DESC,h.id DESC LIMIT 1;
 SELECT * INTO latest_route FROM app.direct_handoff_routes WHERE id=newest.route_id;
 IF participant THEN
  SELECT coalesce(jsonb_agg(jsonb_build_object('section',q.section,'state',q.state) ORDER BY q.section),'[]'::jsonb)
  INTO requests FROM app.handoff_access_inquiries q WHERE q.handoff_id=target.id;
 END IF;
 RETURN jsonb_strip_nulls(jsonb_build_object('thread_id',root.id,'message_id',target.id,
  'owner',owner,'owner_name',(SELECT p.display_name FROM app.operator_subject_profiles p
   WHERE p.organization_id=base.organization_id AND p.subject_id=owner),
  'latest_message_id',newest.id,'recipient_has_read',newest.recipient_seen>0,
  'recipient_has_seen_latest_version',newest.recipient_seen>=newest.version,
  'awaiting_reply_from',CASE WHEN root.stage<>'resolved' AND newest.stage NOT IN ('ready','resolved') THEN latest_route.recipient_id END,
  'stage',root.stage,'scope',CASE WHEN participant THEN 'participant' ELSE 'observer' END,
  'section_count',CASE WHEN participant THEN limit_sections END,'access_requests',requests));
END; $$;

CREATE FUNCTION app.handoff_observed_threads(credential uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('threads',coalesce(jsonb_agg(app.handoff_progress(credential,visible.handoff_id,'view',NULL,NULL)),'[]'::jsonb))
 FROM (
  SELECT o.handoff_id FROM app.handoff_observers o JOIN app.organization_credentials c
  ON c.id=credential AND c.subject_id=o.subject_id
  JOIN app.direct_handoffs h ON h.id=o.handoff_id
  WHERE app.handoff_observed(credential,o.handoff_id)
   AND h.created_at>clock_timestamp()-interval '30 days'
  ORDER BY h.created_at DESC,h.id DESC LIMIT 20
 ) visible;
$$;

REVOKE ALL ON FUNCTION app.handoff_root(uuid),app.handoff_observed(uuid,uuid),
 app.resolve_handoff_recipient(uuid,text,text),app.handoff_progress(uuid,uuid,text,integer,text),
 app.handoff_observed_threads(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_handoff_recipient(uuid,text,text),
 app.handoff_progress(uuid,uuid,text,integer,text),app.handoff_observed_threads(uuid) TO context_app;

ALTER FUNCTION app.direct_handoff_read(uuid,text,uuid) RENAME TO direct_handoff_read_with_compose;
REVOKE ALL ON FUNCTION app.direct_handoff_read_with_compose(uuid,text,uuid) FROM context_app;
CREATE FUNCTION app.direct_handoff_read(credential uuid, mode text, before_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb:=app.direct_handoff_read_with_compose(credential,mode,before_id);
BEGIN
 IF result IS NULL OR mode<>'inbox' THEN RETURN result; END IF;
 RETURN jsonb_set(result,'{handoffs}',coalesce((
  SELECT jsonb_agg(e.item
   ||CASE WHEN reference.handoff_id IS NULL THEN '{}'::jsonb
    WHEN app.handoff_verified_source(r,reference.record_id,reference.version)
     THEN jsonb_build_object('verified_reference',jsonb_build_object('id',reference.record_id,'version',reference.version))
    ELSE jsonb_build_object('verified_reference','[redacted]') END
   ||CASE WHEN h.compose_body IS NOT NULL AND h.reply_to IS NOT NULL
     THEN jsonb_build_object('reply_to',h.reply_to) ELSE '{}'::jsonb END ORDER BY e.ordinality)
  FROM jsonb_array_elements(result->'handoffs') WITH ORDINALITY e(item,ordinality)
  JOIN app.direct_handoffs h ON h.id=(e.item->>'id')::uuid
  JOIN app.direct_handoff_routes r ON r.id=h.route_id
  LEFT JOIN app.handoff_compose_references reference ON reference.handoff_id=h.id
 ),'[]'::jsonb));
END; $$;
REVOKE ALL ON FUNCTION app.direct_handoff_read(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_read(uuid,text,uuid) TO context_app;

CREATE FUNCTION app.health_ready_076() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_075() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='076_handoff_followup');
$$;
REVOKE ALL ON FUNCTION app.health_ready_076() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_076() TO context_app;

-- A requested display name is metadata for the operator. It never proves an
-- identity or selects an existing teammate account.
ALTER TABLE app.access_requests ADD COLUMN display_name text
 CHECK(display_name IS NULL OR (char_length(display_name) BETWEEN 1 AND 80 AND display_name!~'[[:cntrl:]]'));

CREATE FUNCTION app.control_request_access_named(requested_id uuid,requested_username text,proof text,name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE receipt jsonb;
BEGIN
 IF name IS NOT NULL AND (char_length(trim(name)) NOT BETWEEN 1 AND 80 OR name~'[[:cntrl:]]')
 THEN RAISE EXCEPTION 'invalid display name' USING ERRCODE='22023'; END IF;
 receipt:=app.control_request_access(requested_id,requested_username,proof);
 IF name IS NOT NULL THEN
  UPDATE app.access_requests r SET display_name=trim(name)
   WHERE r.id=(receipt->>'id')::uuid AND r.organization_id=app.control_organization()
    AND r.proof_hash=proof AND r.display_name IS NULL AND r.state='pending';
 END IF;
 RETURN receipt;
END; $$;

CREATE OR REPLACE FUNCTION app.control_access_requests() RETURNS SETOF jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('id',r.id,'username',r.username,'display_name',r.display_name,
  'pairing_code',upper(left(r.proof_hash,10)),'created_at',r.created_at,'expires_at',r.expires_at,'state',r.state))
 FROM app.access_requests r WHERE r.organization_id=app.control_organization()
 AND r.expires_at>clock_timestamp() ORDER BY r.created_at DESC LIMIT 100;
$$;

CREATE FUNCTION app.control_issue_named_credential(requested_id uuid,requested_subject uuid,
 requested_username text,requested_label text,requested_hash text,requested_role text,days integer,
 selected_projects uuid[],name text)
RETURNS TABLE(id uuid,subject_id uuid,expires_at timestamptz,scopes text[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE issued record;
BEGIN
 IF name IS NOT NULL AND (requested_subject IS NOT NULL OR char_length(trim(name)) NOT BETWEEN 1 AND 80 OR name~'[[:cntrl:]]')
 THEN RAISE EXCEPTION 'invalid display name' USING ERRCODE='22023'; END IF;
 SELECT * INTO issued FROM app.control_issue_credential(requested_id,requested_subject,requested_username,
  requested_label,requested_hash,requested_role,days,selected_projects);
 IF name IS NOT NULL THEN
  UPDATE app.operator_subject_profiles p SET display_name=trim(name)
   WHERE p.organization_id=app.control_organization() AND p.subject_id=issued.subject_id;
 END IF;
 RETURN QUERY SELECT issued.id,issued.subject_id,issued.expires_at,issued.scopes;
END; $$;
REVOKE ALL ON FUNCTION app.control_issue_named_credential(uuid,uuid,text,text,text,text,integer,uuid[],text),
 app.control_request_access_named(uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.control_issue_named_credential(uuid,uuid,text,text,text,text,integer,uuid[],text),
 app.control_request_access_named(uuid,text,text,text) TO context_control;

CREATE OR REPLACE FUNCTION app.control_claim_access(requested_id uuid, proof text, credential_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization(); request app.access_requests%ROWTYPE; enrolled record; a jsonb;
BEGIN
 IF credential_hash IS NULL OR credential_hash!~'^[a-f0-9]{64}$' THEN
  RAISE EXCEPTION 'invalid credential hash' USING ERRCODE='22023';
 END IF;
 SELECT * INTO request FROM app.access_requests r WHERE r.organization_id=org AND r.id=requested_id
 AND r.proof_hash=proof AND expires_at>clock_timestamp() FOR UPDATE;
 IF request.id IS NULL THEN RETURN NULL; END IF;
 IF request.state='claimed' THEN
  IF request.issued_hash<>credential_hash OR NOT app.organization_credential_live(request.id) THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('state','claimed','credential_id',request.id);
 END IF;
 IF request.state<>'approved' THEN RETURN jsonb_build_object('state',request.state); END IF;
 a:=request.approval;
 SELECT * INTO enrolled FROM app.control_issue_named_credential(
  request.id,(a->>'subject_id')::uuid,a->>'username',a->>'name',credential_hash,
  a->>'role',(a->>'days')::integer,
  CASE WHEN a?'project_ids' THEN ARRAY(SELECT jsonb_array_elements_text(a->'project_ids')::uuid) END, a->>'display_name'
 );
 UPDATE app.access_requests SET state='claimed',approval=NULL,issued_hash=credential_hash
 WHERE id=request.id;
 RETURN jsonb_build_object('state','claimed','credential_id',enrolled.id);
END; $$;


CREATE FUNCTION app.handoff_observer_available(credential uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS (
  SELECT 1 FROM app.handoff_observers o JOIN app.organization_credentials c
   ON c.id=credential AND c.subject_id=o.subject_id
  JOIN app.direct_handoffs h ON h.id=o.handoff_id
  WHERE h.created_at>clock_timestamp()-interval '30 days'
   AND app.handoff_observed(credential,h.id)
 );
$$;
REVOKE ALL ON FUNCTION app.handoff_observer_available(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.handoff_observer_available(uuid) TO context_app;
