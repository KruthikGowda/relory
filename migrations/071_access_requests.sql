CREATE TABLE app.access_requests (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES app.organizations(id),
 username text NOT NULL, proof_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '24 hours',
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','denied','claimed')),
 approval jsonb, issued_hash text, UNIQUE(organization_id,proof_hash)
);
REVOKE ALL ON app.access_requests FROM PUBLIC,context_app,context_worker,context_control;

CREATE FUNCTION app.control_request_access(requested_id uuid, requested_username text, proof text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization(); request app.access_requests%ROWTYPE;
BEGIN
 IF requested_username IS NULL OR requested_username!~'^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$'
 OR proof IS NULL OR proof!~'^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'invalid request' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(org::text, 771071));
 DELETE FROM app.access_requests WHERE organization_id=org AND expires_at<=clock_timestamp();
 SELECT * INTO request FROM app.access_requests WHERE organization_id=org AND proof_hash=proof;
 IF request.id IS NULL THEN
  IF (SELECT count(*) FROM app.access_requests WHERE organization_id=org)>=100 THEN
   RAISE EXCEPTION 'queue full' USING ERRCODE='54000';
  END IF;
  INSERT INTO app.access_requests(id,organization_id,username,proof_hash)
  VALUES(requested_id,org,requested_username,proof) RETURNING * INTO request;
 ELSIF request.username<>requested_username THEN
  RAISE EXCEPTION 'request mismatch' USING ERRCODE='42501';
 END IF;
 RETURN jsonb_build_object('id',request.id,'username',request.username,
  'pairing_code',upper(left(request.proof_hash,10)),'expires_at',request.expires_at);
END; $$;

CREATE FUNCTION app.control_access_requests() RETURNS SETOF jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',r.id,'username',r.username,'pairing_code',upper(left(r.proof_hash,10)),
  'created_at',r.created_at,'expires_at',r.expires_at,'state',r.state)
 FROM app.access_requests r WHERE r.organization_id=app.control_organization()
 AND r.expires_at>clock_timestamp() ORDER BY r.created_at DESC LIMIT 100;
$$;

CREATE FUNCTION app.control_decide_access(requested_id uuid,pairing_code text,decision jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid:=app.control_organization();
BEGIN
 UPDATE app.access_requests r SET approval=decision,state=CASE WHEN decision IS NULL THEN 'denied' ELSE 'approved' END
 WHERE r.organization_id=org AND r.id=requested_id AND upper(left(r.proof_hash,10))=pairing_code
 AND expires_at>clock_timestamp() AND state IN ('pending','approved');
 RETURN FOUND;
END; $$;

CREATE FUNCTION app.control_claim_access(requested_id uuid, proof text, credential_hash text)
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
 SELECT * INTO enrolled FROM app.control_issue_credential(
  request.id,(a->>'subject_id')::uuid,a->>'username',a->>'name',credential_hash,
  a->>'role',(a->>'days')::integer,
  CASE WHEN a?'project_ids' THEN ARRAY(SELECT jsonb_array_elements_text(a->'project_ids')::uuid) END
 );
 UPDATE app.access_requests SET state='claimed',approval=NULL,issued_hash=credential_hash
 WHERE id=request.id;
 RETURN jsonb_build_object('state','claimed','credential_id',enrolled.id);
END; $$;

REVOKE ALL ON FUNCTION app.control_request_access(uuid,text,text),app.control_access_requests(),
 app.control_decide_access(uuid,text,jsonb),app.control_claim_access(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.control_request_access(uuid,text,text),app.control_access_requests(),
 app.control_decide_access(uuid,text,jsonb),app.control_claim_access(uuid,text,text) TO context_control;
