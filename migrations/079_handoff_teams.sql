-- A roster groups existing standing routes. It grants neither project access
-- nor source visibility. Routes are configured and replaced only by operators.
CREATE TABLE app.handoff_teams (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES app.organizations(id),
 slug text NOT NULL CHECK(slug ~ '^[a-z0-9][a-z0-9-]{0,47}$'),
 label text NOT NULL CHECK(octet_length(label) BETWEEN 1 AND 80 AND label!~'[[:cntrl:]]'),
 default_workstream_id uuid NOT NULL REFERENCES app.handoff_workstreams(id),
 UNIQUE(organization_id,slug)
);
CREATE TABLE app.handoff_team_routes (
 team_id uuid NOT NULL REFERENCES app.handoff_teams(id),
 route_id uuid NOT NULL REFERENCES app.direct_handoff_routes(id),
 PRIMARY KEY(team_id,route_id)
);
ALTER TABLE app.direct_handoffs ADD COLUMN team_id uuid REFERENCES app.handoff_teams(id);
CREATE TABLE app.handoff_team_receipts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 team_id uuid NOT NULL REFERENCES app.handoff_teams(id),
 sender_id uuid NOT NULL REFERENCES app.subjects(id),
 request_id uuid NOT NULL,
 fingerprint text NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
 recipient_count integer NOT NULL CHECK(recipient_count BETWEEN 1 AND 12),
 workstream_id uuid NOT NULL REFERENCES app.handoff_workstreams(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(team_id,sender_id,request_id)
);
REVOKE ALL ON app.handoff_teams,app.handoff_team_routes,app.handoff_team_receipts
 FROM PUBLIC,context_app,context_worker,context_control;

CREATE FUNCTION app.set_handoff_team(org uuid, team_slug text, team_label text, default_tag text, route_ids uuid[])
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE stream uuid; team uuid;
BEGIN
 SELECT id INTO stream FROM app.handoff_workstreams WHERE organization_id=org AND slug=default_tag;
 IF stream IS NULL OR coalesce(cardinality(route_ids),0) NOT BETWEEN 1 AND 48 OR
  (SELECT count(*) FROM app.direct_handoff_routes r JOIN app.handoff_workstream_routes m
   ON m.route_id=r.id AND m.workstream_id=stream
   WHERE r.id=ANY(route_ids) AND r.organization_id=org AND NOT r.disabled AND cardinality(r.update_environments)>0)
  <>cardinality(route_ids) OR EXISTS(
   SELECT 1 FROM app.direct_handoff_routes r WHERE r.id=ANY(route_ids)
   GROUP BY r.sender_id HAVING count(*)>12 OR count(*)<>count(DISTINCT r.recipient_id)
  ) THEN RETURN NULL; END IF;
 INSERT INTO app.handoff_teams(organization_id,slug,label,default_workstream_id)
 VALUES(org,team_slug,team_label,stream) ON CONFLICT(organization_id,slug)
 DO UPDATE SET label=EXCLUDED.label,default_workstream_id=EXCLUDED.default_workstream_id
 RETURNING id INTO team;
 DELETE FROM app.handoff_team_routes WHERE team_id=team AND route_id<>ALL(route_ids);
 INSERT INTO app.handoff_team_routes(team_id,route_id)
 SELECT team,unnest(route_ids) ON CONFLICT DO NOTHING;
 RETURN team;
END; $$;
REVOKE ALL ON FUNCTION app.set_handoff_team(uuid,text,text,text,uuid[]) FROM PUBLIC,context_app,context_worker,context_control;

-- Keep disabled and revoked entries in the configured list until an operator
-- replaces it. Otherwise a send could quietly reach only part of a roster.
CREATE FUNCTION app.handoff_team_sender_routes(team uuid,org uuid,sender uuid)
RETURNS SETOF app.direct_handoff_routes
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT r.* FROM app.handoff_team_routes m
 JOIN app.handoff_teams t ON t.id=m.team_id AND t.organization_id=org
 JOIN app.direct_handoff_routes r ON r.id=m.route_id AND r.organization_id=org
 WHERE m.team_id=team AND r.sender_id=sender;
$$;

CREATE FUNCTION app.list_handoff_teams(credential uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('teams',coalesce(jsonb_agg(to_jsonb(teams) ORDER BY teams.slug),'[]'::jsonb))
 FROM (
  SELECT t.slug,t.label,w.slug AS default_workstream
  FROM app.organization_credentials c
  JOIN app.handoff_teams t ON t.organization_id=c.organization_id
  JOIN app.handoff_workstreams w ON w.id=t.default_workstream_id AND w.organization_id=t.organization_id
  WHERE c.id=credential AND app.organization_credential_live(credential,'work:write')
  AND EXISTS(
   SELECT 1 FROM app.handoff_team_routes m JOIN app.live_direct_handoff_routes(credential,true) r ON r.id=m.route_id
   WHERE m.team_id=t.id AND r.sender_id=c.subject_id
  )
  ORDER BY t.slug LIMIT 20
 ) teams;
$$;

CREATE FUNCTION app.send_team_handoff(credential uuid,requested_team text,nonce uuid,tag text,chat text,kind text,payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor app.organization_credentials; roster app.handoff_teams; prior app.handoff_team_receipts;
 stream uuid; stream_label text; fingerprint text; selected uuid[]; total integer; distinct_members integer;
 route uuid; result jsonb;
BEGIN
 IF NOT app.organization_credential_live(credential,'work:write') THEN RETURN NULL; END IF;
 SELECT * INTO actor FROM app.organization_credentials WHERE id=credential;
 SELECT t.* INTO roster FROM app.handoff_teams t
 WHERE t.organization_id=actor.organization_id AND t.slug=requested_team
 AND EXISTS(SELECT 1 FROM app.handoff_team_sender_routes(t.id,actor.organization_id,actor.subject_id))
 FOR UPDATE;
 IF roster.id IS NULL THEN RETURN NULL; END IF;

 fingerprint:=encode(sha256(convert_to(jsonb_build_array(tag,kind,payload)::text,'UTF8')),'hex');
 SELECT * INTO prior FROM app.handoff_team_receipts rec
 WHERE rec.team_id=roster.id AND rec.sender_id=actor.subject_id AND rec.request_id=nonce;
 IF prior.id IS NOT NULL THEN
  IF prior.fingerprint IS DISTINCT FROM fingerprint OR prior.created_at<=clock_timestamp()-interval '30 days'
  THEN RETURN jsonb_build_object('conflict',true); END IF;
  SELECT w.label INTO stream_label FROM app.handoff_workstreams w WHERE w.id=prior.workstream_id;
  RETURN jsonb_build_object('id',prior.id,'stage','requested','team',roster.label,
   'workstream',stream_label,'recipient_count',prior.recipient_count);
 END IF;

 IF tag IS NULL THEN
  stream:=coalesce(app.handoff_chat_workstream(credential,chat,false),roster.default_workstream_id);
 ELSE
  SELECT w.id INTO stream FROM app.available_handoff_workstreams(credential) w WHERE w.slug=tag;
 END IF;
 SELECT w.label INTO stream_label FROM app.handoff_workstreams w
 WHERE w.id=stream AND w.organization_id=actor.organization_id;
 IF stream_label IS NULL THEN RETURN jsonb_build_object('team_route_unavailable',true); END IF;

 SELECT count(*),count(DISTINCT r.recipient_id),array_agg(r.id ORDER BY r.id)
 INTO total,distinct_members,selected FROM app.handoff_team_sender_routes(roster.id,actor.organization_id,actor.subject_id) r;
 IF total<1 OR total>12 OR total<>distinct_members OR EXISTS(
   SELECT 1 FROM unnest(selected) AS choice(id)
   WHERE NOT EXISTS(
    SELECT 1 FROM app.live_direct_handoff_routes(credential,true) r
    JOIN app.handoff_workstream_routes m ON m.route_id=r.id AND m.workstream_id=stream
    WHERE r.id=choice.id AND cardinality(r.update_environments)>0
    AND (kind<>'status' OR (payload->>'environment')=ANY(r.update_environments))
   )
  ) THEN RETURN jsonb_build_object('team_route_unavailable',true); END IF;

 -- The whole dispatch rolls back if any recipient cannot receive it, even if
 -- earlier recipients passed. The same per-recipient sharing rules always run.
 BEGIN
  FOREACH route IN ARRAY selected LOOP
   result:=app.send_workstream_handoff(credential,route,gen_random_uuid(),stream,kind,payload,NULL);
   IF result IS NULL OR NOT (result?'id') THEN
    RAISE EXCEPTION USING ERRCODE='PT089', MESSAGE='Team handoff was not delivered';
   END IF;
   UPDATE app.direct_handoffs SET team_id=roster.id WHERE id=(result->>'id')::uuid AND route_id=route;
  END LOOP;
  -- Limit monthly delivery bursts and retain expired request IDs for a retry grace period.
  IF (SELECT count(*) FROM app.handoff_team_receipts WHERE team_id=roster.id AND sender_id=actor.subject_id
      AND created_at>clock_timestamp()-interval '30 days')>=256 THEN
   result:=jsonb_build_object('capacity',true);
   RAISE EXCEPTION USING ERRCODE='PT089', MESSAGE='Team handoff capacity reached';
  END IF;
  DELETE FROM app.handoff_team_receipts WHERE team_id=roster.id AND sender_id=actor.subject_id
   AND created_at<=clock_timestamp()-interval '90 days';
  INSERT INTO app.handoff_team_receipts(team_id,sender_id,request_id,fingerprint,recipient_count,workstream_id)
  VALUES(roster.id,actor.subject_id,nonce,fingerprint,total,stream) RETURNING * INTO prior;
 EXCEPTION WHEN SQLSTATE 'PT089' THEN
  RETURN coalesce(result,jsonb_build_object('team_route_unavailable',true));
 END;
 RETURN jsonb_build_object('id',prior.id,'stage','requested','team',roster.label,
  'workstream',stream_label,'recipient_count',prior.recipient_count);
END; $$;

REVOKE ALL ON FUNCTION app.handoff_team_sender_routes(uuid,uuid,uuid),app.list_handoff_teams(uuid),
 app.send_team_handoff(uuid,text,uuid,text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.list_handoff_teams(uuid),
 app.send_team_handoff(uuid,text,uuid,text,text,text,jsonb) TO context_app;

-- Decorate only rows already selected by the authorized personal inbox.
ALTER FUNCTION app.routed_handoff_read(uuid,text,uuid,text,text,boolean) RENAME TO routed_handoff_read_base;
REVOKE ALL ON FUNCTION app.routed_handoff_read_base(uuid,text,uuid,text,text,boolean) FROM context_app;
CREATE FUNCTION app.routed_handoff_read(credential uuid,mode text,before_id uuid,chat text,tag text,include_all boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE result jsonb:=app.routed_handoff_read_base(credential,mode,before_id,chat,tag,include_all);
BEGIN
 IF mode<>'inbox' OR result IS NULL THEN RETURN result; END IF;
 RETURN jsonb_set(result,'{handoffs}',coalesce((
  SELECT jsonb_agg(e.item||CASE WHEN t.id IS NULL THEN '{}'::jsonb
   ELSE jsonb_build_object('team',t.label) END ORDER BY e.ordinality)
  FROM jsonb_array_elements(result->'handoffs') WITH ORDINALITY e(item,ordinality)
  LEFT JOIN app.direct_handoffs h ON h.id=(e.item->>'id')::uuid
  LEFT JOIN app.handoff_teams t ON t.id=h.team_id
 ),'[]'::jsonb));
END; $$;
REVOKE ALL ON FUNCTION app.routed_handoff_read(uuid,text,uuid,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.routed_handoff_read(uuid,text,uuid,text,text,boolean) TO context_app;

CREATE FUNCTION app.health_ready_079() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_078() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='079_handoff_teams');
$$;
REVOKE ALL ON FUNCTION app.health_ready_079() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_079() TO context_app;
