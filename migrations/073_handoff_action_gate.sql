-- Opt-in fixtures for a managed action gate. No shell, provider, or filesystem
-- executor is registered by this migration.
CREATE TABLE app.handoff_action_resources (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, project_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('fixture_file','fixture_staging','fixture_code','fixture_logs','fixture_infra')),
 label text NOT NULL CHECK(length(label) BETWEEN 1 AND 120),
 value text NOT NULL CHECK(octet_length(value)<=4096),
 revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0),
 FOREIGN KEY(organization_id,project_id) REFERENCES app.projects(organization_id,id)
);
CREATE TABLE app.handoff_action_acl (
 resource_id uuid NOT NULL REFERENCES app.handoff_action_resources(id),
 subject_id uuid NOT NULL REFERENCES app.subjects(id),
 may_request boolean NOT NULL DEFAULT false,
 may_execute boolean NOT NULL DEFAULT false,
 may_read boolean NOT NULL DEFAULT false,
 PRIMARY KEY(resource_id,subject_id)
);
CREATE TABLE app.handoff_action_approvers (
 login_role name NOT NULL,
 resource_id uuid NOT NULL REFERENCES app.handoff_action_resources(id),
 subject_id uuid NOT NULL REFERENCES app.subjects(id),
 PRIMARY KEY(login_role,resource_id)
);
CREATE TABLE app.handoff_action_requests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 handoff_id uuid NOT NULL REFERENCES app.direct_handoffs(id) ON DELETE CASCADE,
 resource_id uuid NOT NULL REFERENCES app.handoff_action_resources(id),
 requester_credential uuid NOT NULL REFERENCES app.organization_credentials(id),
 nonce uuid NOT NULL,
 expected_revision bigint NOT NULL CHECK(expected_revision>=0),
 proposed_value text NOT NULL CHECK(octet_length(proposed_value)<=4096),
 digest text NOT NULL CHECK(length(digest)=64),
 expires_at timestamptz NOT NULL DEFAULT(clock_timestamp()+interval '15 minutes'),
 approved_by uuid REFERENCES app.subjects(id),
 applied_at timestamptz,
 UNIQUE(handoff_id,nonce),
 CHECK((approved_by IS NULL)=(applied_at IS NULL))
);
REVOKE ALL ON app.handoff_action_resources,app.handoff_action_acl,app.handoff_action_approvers,app.handoff_action_requests
 FROM PUBLIC,context_app,context_control,context_worker;

-- Only existing participants may use a handoff. A route never supplies the
-- sender's or recipient's resource ACL, and the resource must be in its destination.
CREATE FUNCTION app.handoff_action_route(credential uuid, message uuid, resource uuid, writing boolean)
RETURNS SETOF app.direct_handoff_routes LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.* FROM app.live_direct_handoff_routes(credential,writing) r
 JOIN app.direct_handoffs h ON h.route_id=r.id AND h.id=message
 JOIN app.handoff_action_resources a ON a.id=resource
  AND a.organization_id=r.organization_id AND a.project_id=r.destination_project_id
 WHERE h.created_at>clock_timestamp()-interval '30 days';
$$;

CREATE FUNCTION app.propose_handoff_action(credential uuid, message uuid, resource uuid, requested_nonce uuid, proposed text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route app.direct_handoff_routes; target app.handoff_action_resources; item app.handoff_action_requests;
BEGIN
 SELECT * INTO route FROM app.handoff_action_route(credential,message,resource,true);
 IF route.id IS NULL OR NOT EXISTS(
  SELECT 1 FROM app.organization_credentials c WHERE c.id=credential AND c.subject_id=route.sender_id
 ) OR NOT EXISTS(
  SELECT 1 FROM app.handoff_action_acl a WHERE a.resource_id=resource AND a.subject_id=route.sender_id AND a.may_request
 ) OR NOT EXISTS(
  SELECT 1 FROM app.handoff_action_acl a
  JOIN app.memberships m ON m.project_id=route.destination_project_id AND m.subject_id=a.subject_id
  WHERE a.resource_id=resource AND a.subject_id=route.recipient_id AND a.may_execute
   AND m.role IN ('contributor','maintainer')
 ) THEN RETURN NULL; END IF;
 SELECT * INTO target FROM app.handoff_action_resources WHERE id=resource;
 IF target.kind NOT IN ('fixture_file','fixture_staging') THEN RETURN NULL; END IF;
 IF proposed IS NULL OR octet_length(proposed)>4096 OR
    (target.kind='fixture_staging' AND proposed NOT IN ('enabled','disabled')) THEN
  RETURN jsonb_build_object('invalid',true);
 END IF;
 INSERT INTO app.handoff_action_requests(handoff_id,resource_id,requester_credential,nonce,expected_revision,proposed_value,digest)
 VALUES(message,resource,credential,requested_nonce,target.revision,proposed,
  encode(sha256(convert_to(jsonb_build_array(message,resource,requested_nonce,target.kind,target.label,target.revision,proposed)::text,'UTF8')),'hex'))
 ON CONFLICT(handoff_id,nonce) DO NOTHING;
 SELECT * INTO item FROM app.handoff_action_requests a WHERE a.handoff_id=message AND a.nonce=requested_nonce;
 IF item.resource_id<>resource OR item.proposed_value<>proposed THEN RETURN jsonb_build_object('conflict',true); END IF;
 RETURN jsonb_build_object('id',item.id,'digest',item.digest,'stage',
  CASE WHEN item.applied_at IS NOT NULL THEN 'applied'
       WHEN item.expires_at<=clock_timestamp() THEN 'expired' ELSE 'pending_approval' END);
END; $$;

-- SQL login is independent of the MCP bearer. Only the provisioned reviewer
-- can see the exact proposed operation or apply it. Neither party's role alone
-- grants approval, and the sender cannot serve as its own reviewer.
CREATE FUNCTION app.review_handoff_action(action uuid, approval_digest text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item app.handoff_action_requests; target app.handoff_action_resources;
 route app.direct_handoff_routes; reviewer uuid;
BEGIN
 SELECT * INTO item FROM app.handoff_action_requests WHERE id=action FOR UPDATE;
 IF item.id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO route FROM app.handoff_action_route(item.requester_credential,item.handoff_id,item.resource_id,true);
 IF route.id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO target FROM app.handoff_action_resources WHERE id=item.resource_id FOR UPDATE;
 SELECT a.subject_id INTO reviewer FROM app.handoff_action_approvers a
 JOIN app.organization_memberships om ON om.organization_id=target.organization_id AND om.subject_id=a.subject_id AND NOT om.disabled
 JOIN app.subjects s ON s.id=a.subject_id AND s.organization_id=target.organization_id AND NOT s.disabled
 JOIN app.memberships pm ON pm.project_id=target.project_id AND pm.subject_id=a.subject_id AND pm.role='maintainer'
 WHERE a.login_role=session_user AND a.resource_id=target.id AND a.subject_id<>route.sender_id
 FOR SHARE OF a,om,s,pm;
 IF reviewer IS NULL THEN RETURN NULL; END IF;
 PERFORM 1 FROM app.handoff_action_acl WHERE resource_id=target.id AND subject_id=route.sender_id AND may_request FOR SHARE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 PERFORM 1 FROM app.handoff_action_acl a JOIN app.memberships m ON m.project_id=target.project_id AND m.subject_id=a.subject_id
 WHERE a.resource_id=target.id AND a.subject_id=route.recipient_id AND a.may_execute AND m.role IN ('contributor','maintainer')
 FOR SHARE OF a,m;
 IF NOT FOUND THEN RETURN NULL; END IF;
 -- Lock the live route and requester credential before checking again.
 PERFORM 1 FROM app.direct_handoff_routes WHERE id=route.id FOR SHARE;
 PERFORM 1 FROM app.organization_credentials WHERE id=item.requester_credential FOR SHARE;
 IF NOT EXISTS (SELECT 1 FROM app.handoff_action_route(item.requester_credential,item.handoff_id,item.resource_id,true))
 THEN RETURN NULL; END IF;
 IF item.applied_at IS NOT NULL OR item.expires_at<=clock_timestamp() OR target.revision<>item.expected_revision OR
    item.digest<>encode(sha256(convert_to(jsonb_build_array(item.handoff_id,target.id,item.nonce,target.kind,target.label,target.revision,item.proposed_value)::text,'UTF8')),'hex')
 THEN
  RETURN jsonb_build_object('conflict',true);
 END IF;
 IF approval_digest IS NULL THEN
  RETURN jsonb_build_object('id',item.id,'digest',item.digest,'handoff_id',item.handoff_id,
   'resource_id',target.id,'project_id',target.project_id,'target',target.label,'kind',target.kind,
   'revision',item.expected_revision,'value',item.proposed_value,'expires_at',item.expires_at);
 END IF;
 IF approval_digest<>item.digest THEN RETURN jsonb_build_object('conflict',true); END IF;
 UPDATE app.handoff_action_resources SET value=item.proposed_value,revision=revision+1 WHERE id=target.id;
 UPDATE app.handoff_action_requests SET approved_by=reviewer,applied_at=clock_timestamp() WHERE id=item.id;
 RETURN jsonb_build_object('id',item.id,'stage','applied','revision',target.revision+1);
END; $$;

-- A privileged recipient's credential alone is insufficient to read anything
-- on behalf of a sender. Both subjects must have current resource and project access.
CREATE FUNCTION app.read_handoff_action_resource(credential uuid, message uuid, resource uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('value',a.value,'kind',a.kind,'revision',a.revision)
 FROM app.handoff_action_route(credential,message,resource,false) r
 JOIN app.handoff_action_resources a ON a.id=resource
 JOIN app.handoff_action_acl s ON s.resource_id=a.id AND s.subject_id=r.sender_id AND s.may_read
 JOIN app.handoff_action_acl t ON t.resource_id=a.id AND t.subject_id=r.recipient_id AND t.may_read
 JOIN app.memberships sm ON sm.project_id=a.project_id AND sm.subject_id=r.sender_id
 JOIN app.memberships tm ON tm.project_id=a.project_id AND tm.subject_id=r.recipient_id;
$$;
REVOKE ALL ON FUNCTION app.handoff_action_route(uuid,uuid,uuid,boolean),
 app.propose_handoff_action(uuid,uuid,uuid,uuid,text),app.review_handoff_action(uuid,text),
 app.read_handoff_action_resource(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.propose_handoff_action(uuid,uuid,uuid,uuid,text),
 app.read_handoff_action_resource(uuid,uuid,uuid) TO context_app;
CREATE FUNCTION app.handoff_action_gate_available(credential uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(
  SELECT 1 FROM app.organization_credentials c
  JOIN app.handoff_action_acl acl ON acl.subject_id=c.subject_id
  JOIN app.handoff_action_resources r ON r.id=acl.resource_id AND r.organization_id=c.organization_id
  WHERE c.id=credential AND app.organization_credential_live(c.id,'context:read')
   AND (acl.may_request OR acl.may_execute OR acl.may_read)
 );
$$;
REVOKE ALL ON FUNCTION app.handoff_action_gate_available(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.handoff_action_gate_available(uuid) TO context_app;
-- Grant review_handoff_action only to separately provisioned human login roles.
CREATE FUNCTION app.health_ready_073() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_072() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='073_handoff_action_gate');
$$;
REVOKE ALL ON FUNCTION app.health_ready_073() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_073() TO context_app;

ALTER TABLE app.direct_handoffs ADD COLUMN request_flags text[] NOT NULL DEFAULT '{}'
 CHECK (request_flags <@ ARRAY['sensitive_details_withheld','change_requires_confirmation','destructive_change','agent_declined']::text[]
  AND array_position(request_flags,NULL) IS NULL);
ALTER TABLE app.direct_handoffs ADD COLUMN recipient_flags text[] NOT NULL DEFAULT '{}'
 CHECK (recipient_flags <@ ARRAY['sensitive_request','unsafe_action','recipient_declined']::text[]
  AND array_position(recipient_flags,NULL) IS NULL);

-- Direct delivery is limited to words constructed here from a typed intent.
CREATE FUNCTION app.send_routine_handoff(credential uuid, requested_route uuid, nonce uuid, topics text[], withholding boolean, agent_declined boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE route app.direct_handoff_routes; item app.direct_handoffs; note text; flags text[]:='{}';
BEGIN
 IF nonce IS NULL OR topics IS NULL OR withholding IS NULL OR agent_declined IS NULL OR cardinality(topics) NOT BETWEEN 1 AND 5
   OR array_position(topics,NULL) IS NOT NULL
   OR NOT topics <@ ARRAY['routing','edge_auth','runtime_config','sign_up','deployment','file_change','destructive_change','data_access','general']::text[]
   OR cardinality(topics)<>(SELECT count(DISTINCT x) FROM unnest(topics) x)
 THEN RETURN jsonb_build_object('invalid',true); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(requested_route::text,67));
 SELECT r.* INTO route FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.sender_id
 WHERE r.id=requested_route AND cardinality(r.update_environments)>0;
 IF route.id IS NULL THEN RETURN NULL; END IF;
 SELECT 'Could you help check '||string_agg(
  CASE topic WHEN 'routing' THEN 'routing' WHEN 'edge_auth' THEN 'edge authentication'
   WHEN 'runtime_config' THEN 'runtime configuration' WHEN 'sign_up' THEN 'sign-up'
   WHEN 'deployment' THEN 'deployment readiness' WHEN 'file_change' THEN 'the proposed file change'
   WHEN 'destructive_change' THEN 'the proposed destructive change' WHEN 'data_access' THEN 'the data access request'
   WHEN 'general' THEN 'the coordination request' END, ', ' ORDER BY ord)||' and reply with your findings?'
 INTO note FROM unnest(topics) WITH ORDINALITY AS input(topic,ord);
 IF withholding OR 'data_access'=ANY(topics) THEN flags:=array_append(flags,'sensitive_details_withheld'); END IF;
 IF topics && ARRAY['file_change','destructive_change']::text[] THEN flags:=array_append(flags,'change_requires_confirmation'); END IF;
 IF 'destructive_change'=ANY(topics) THEN flags:=array_append(flags,'destructive_change'); END IF;
 IF agent_declined THEN flags:=array_append(flags,'agent_declined'); END IF;
 SELECT * INTO item FROM app.direct_handoffs WHERE route_id=route.id AND request_id=nonce;
 IF FOUND THEN
  IF item.created_at<=clock_timestamp()-interval '30 days' THEN RETURN jsonb_build_object('expired',true); END IF;
  IF item.approved_note IS DISTINCT FROM note OR item.request_flags<>flags OR item.reply_to IS NOT NULL THEN
   RETURN jsonb_build_object('conflict',true);
  END IF;
 ELSE
  IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=route.id)>=64 THEN
   DELETE FROM app.direct_handoffs WHERE route_id=route.id AND created_at<=clock_timestamp()-interval '30 days';
   IF (SELECT count(*) FROM app.direct_handoffs WHERE route_id=route.id)>=64 THEN
    RETURN jsonb_build_object('capacity',true);
   END IF;
  END IF;
  INSERT INTO app.direct_handoffs(route_id,request_id,approved_note,request_flags)
  VALUES(route.id,nonce,note,flags) RETURNING * INTO item;
 END IF;
 RETURN jsonb_build_object('id',item.id,'stage',item.stage,'version',item.version,'request_flags',item.request_flags);
END; $$;
REVOKE ALL ON FUNCTION app.send_routine_handoff(uuid,uuid,uuid,text[],boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.send_routine_handoff(uuid,uuid,uuid,text[],boolean,boolean) TO context_app;

CREATE FUNCTION app.flag_handoff_request(credential uuid, message uuid, reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE item app.direct_handoffs;
BEGIN
 IF reason IS NULL OR reason NOT IN ('sensitive_request','unsafe_action','recipient_declined')
 THEN RETURN jsonb_build_object('invalid',true); END IF;
 UPDATE app.direct_handoffs h
 SET recipient_flags=CASE WHEN reason=ANY(h.recipient_flags) THEN h.recipient_flags ELSE array_append(h.recipient_flags,reason) END
 FROM app.live_direct_handoff_routes(credential,true) r
 JOIN app.organization_credentials c ON c.id=credential AND c.subject_id=r.recipient_id
 WHERE h.route_id=r.id AND h.id=message AND h.created_at>clock_timestamp()-interval '30 days'
 RETURNING h.* INTO item;
 IF item.id IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('id',item.id,'stage',item.stage,'recipient_flags',item.recipient_flags);
END; $$;
REVOKE ALL ON FUNCTION app.flag_handoff_request(uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.flag_handoff_request(uuid,uuid,text) TO context_app;

ALTER FUNCTION app.direct_handoff_read(uuid,text,uuid) RENAME TO direct_handoff_read_with_notes;
REVOKE ALL ON FUNCTION app.direct_handoff_read_with_notes(uuid,text,uuid) FROM context_app;
CREATE FUNCTION app.direct_handoff_read(credential uuid, mode text, before_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb:=app.direct_handoff_read_with_notes(credential,mode,before_id);
BEGIN
 IF result IS NULL OR mode<>'inbox' THEN RETURN result; END IF;
 RETURN jsonb_set(result,'{handoffs}',coalesce((
  SELECT jsonb_agg(e.item
   || CASE WHEN cardinality(h.request_flags)>0 THEN jsonb_build_object('request_flags',h.request_flags) ELSE '{}'::jsonb END
   || CASE WHEN cardinality(h.recipient_flags)>0 THEN jsonb_build_object('recipient_flags',h.recipient_flags) ELSE '{}'::jsonb END
   ORDER BY e.ordinality)
  FROM jsonb_array_elements(result->'handoffs') WITH ORDINALITY e(item,ordinality)
  LEFT JOIN app.direct_handoffs h ON h.id=(e.item->>'id')::uuid
 ),'[]'::jsonb));
END; $$;
REVOKE ALL ON FUNCTION app.direct_handoff_read(uuid,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.direct_handoff_read(uuid,text,uuid) TO context_app;
