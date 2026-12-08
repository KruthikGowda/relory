-- Ticket content and the approved audience are owner-managed. Agents can append
-- coordination events as themselves through the restricted functions below.
CREATE TABLE app.ticket_threads (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES app.organizations(id),
 ticket text NOT NULL CHECK(ticket ~ '^[A-Z][A-Z0-9]{1,15}-[0-9]{1,12}$'),
 title text NOT NULL CHECK(octet_length(title) BETWEEN 1 AND 160),
 objective text NOT NULL CHECK(octet_length(objective) BETWEEN 1 AND 800),
 lead_id uuid NOT NULL,
 owner_id uuid NOT NULL,
 revision integer NOT NULL DEFAULT 0,
 sealed boolean NOT NULL DEFAULT false,
 resolution_seq integer,
 owner_seq integer,
 disabled boolean NOT NULL DEFAULT false,
 UNIQUE(organization_id,id), UNIQUE(organization_id,ticket),
 FOREIGN KEY(organization_id,lead_id) REFERENCES app.subjects(organization_id,id),
 FOREIGN KEY(organization_id,owner_id) REFERENCES app.subjects(organization_id,id)
);
CREATE TABLE app.ticket_thread_members (
 organization_id uuid NOT NULL,
 thread_id uuid NOT NULL,
 subject_id uuid NOT NULL,
 project_id uuid NOT NULL,
 seen_seq integer NOT NULL DEFAULT 0,
 disabled boolean NOT NULL DEFAULT false,
 PRIMARY KEY(thread_id,subject_id),
 FOREIGN KEY(organization_id,thread_id) REFERENCES app.ticket_threads(organization_id,id),
 FOREIGN KEY(organization_id,subject_id) REFERENCES app.subjects(organization_id,id),
 FOREIGN KEY(organization_id,project_id) REFERENCES app.projects(organization_id,id)
);
CREATE INDEX ticket_thread_member_inbox ON app.ticket_thread_members(organization_id,subject_id,thread_id) WHERE NOT disabled;
CREATE TABLE app.ticket_thread_facts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 thread_id uuid NOT NULL REFERENCES app.ticket_threads(id),
 label text NOT NULL CHECK(octet_length(label) BETWEEN 1 AND 120),
 body text NOT NULL CHECK(octet_length(body) BETWEEN 1 AND 700),
 UNIQUE(thread_id,id)
);
CREATE TABLE app.ticket_thread_events (
 thread_id uuid NOT NULL,
 seq integer NOT NULL,
 actor_id uuid NOT NULL,
 request_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('acknowledge','blocked','ready','question','reply','decision','assign','resolve')),
 fact_id uuid,
 reply_to integer,
 assignee_id uuid,
 expected_revision integer,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(thread_id,seq),
 UNIQUE(thread_id,actor_id,request_id),
 FOREIGN KEY(thread_id,actor_id) REFERENCES app.ticket_thread_members(thread_id,subject_id),
 FOREIGN KEY(thread_id,assignee_id) REFERENCES app.ticket_thread_members(thread_id,subject_id),
 FOREIGN KEY(thread_id,fact_id) REFERENCES app.ticket_thread_facts(thread_id,id),
 FOREIGN KEY(thread_id,reply_to) REFERENCES app.ticket_thread_events(thread_id,seq)
);
CREATE INDEX ticket_thread_events_kind ON app.ticket_thread_events(thread_id,kind,seq DESC);
CREATE INDEX ticket_thread_events_reply ON app.ticket_thread_events(thread_id,reply_to) WHERE reply_to IS NOT NULL;
REVOKE ALL ON app.ticket_threads,app.ticket_thread_members,app.ticket_thread_facts,app.ticket_thread_events FROM PUBLIC,context_app,context_worker,context_control;

DO $$
DECLARE t regclass;
BEGIN
 FOREACH t IN ARRAY ARRAY['app.ticket_threads'::regclass,'app.ticket_thread_facts'::regclass,'app.ticket_thread_events'::regclass] LOOP
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('CREATE POLICY ticket_thread_owner ON %s USING (current_user=pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=%L::regclass)))',t,t::text);
 END LOOP;
END; $$;

-- Once a thread has content, newly granted readers need a separate thread with
-- a deliberately approved brief. Existing participants can be withdrawn.
CREATE FUNCTION app.ticket_thread_audience_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  PERFORM 1 FROM app.ticket_threads WHERE id=NEW.thread_id AND NOT sealed FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ticket audience is already sealed'; END IF;
 ELSIF (to_jsonb(OLD)-'seen_seq'-'disabled') IS DISTINCT FROM
       (to_jsonb(NEW)-'seen_seq'-'disabled') OR (OLD.disabled AND NOT NEW.disabled) THEN
  RAISE EXCEPTION 'ticket audience can only be withdrawn';
 END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION app.ticket_thread_audience_guard() FROM PUBLIC;
CREATE TRIGGER ticket_thread_audience_guard BEFORE INSERT OR UPDATE ON app.ticket_thread_members
 FOR EACH ROW EXECUTE FUNCTION app.ticket_thread_audience_guard();
CREATE FUNCTION app.ticket_thread_seal_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF OLD.sealed AND (NOT NEW.sealed OR (OLD.id,OLD.organization_id,OLD.ticket,OLD.title,OLD.objective,OLD.lead_id)
    IS DISTINCT FROM (NEW.id,NEW.organization_id,NEW.ticket,NEW.title,NEW.objective,NEW.lead_id))
 THEN RAISE EXCEPTION 'published ticket details and audience are sealed'; END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION app.ticket_thread_seal_guard() FROM PUBLIC;
CREATE TRIGGER ticket_thread_seal_guard BEFORE UPDATE ON app.ticket_threads
 FOR EACH ROW EXECUTE FUNCTION app.ticket_thread_seal_guard();
CREATE FUNCTION app.ticket_thread_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'approved ticket evidence and event history are immutable'; END; $$;
REVOKE ALL ON FUNCTION app.ticket_thread_immutable() FROM PUBLIC;
CREATE TRIGGER ticket_thread_fact_immutable BEFORE UPDATE ON app.ticket_thread_facts
 FOR EACH ROW EXECUTE FUNCTION app.ticket_thread_immutable();
CREATE TRIGGER ticket_thread_event_immutable BEFORE UPDATE ON app.ticket_thread_events
 FOR EACH ROW EXECUTE FUNCTION app.ticket_thread_immutable();

CREATE FUNCTION app.ticket_thread_active_members(thread uuid)
RETURNS SETOF app.ticket_thread_members
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT m.* FROM app.ticket_thread_members m
 JOIN app.organization_memberships o ON o.organization_id=m.organization_id AND o.subject_id=m.subject_id
 JOIN app.subjects s ON s.organization_id=m.organization_id AND s.id=m.subject_id
 JOIN app.memberships p ON p.organization_id=m.organization_id AND p.project_id=m.project_id AND p.subject_id=m.subject_id
 WHERE m.thread_id=thread AND NOT m.disabled AND NOT o.disabled AND NOT s.disabled
 AND app.project_recovery_ready(m.project_id);
$$;
REVOKE ALL ON FUNCTION app.ticket_thread_active_members(uuid) FROM PUBLIC;

CREATE FUNCTION app.ticket_thread_access(credential uuid, thread uuid, writing boolean)
RETURNS SETOF app.ticket_thread_members
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT m.* FROM app.organization_credentials c
 JOIN app.ticket_thread_members i ON i.organization_id=c.organization_id AND i.subject_id=c.subject_id
 JOIN app.ticket_threads t ON t.id=i.thread_id
 CROSS JOIN LATERAL app.ticket_thread_active_members(t.id) m
 JOIN app.memberships p ON p.project_id=m.project_id AND p.subject_id=m.subject_id
 WHERE c.id=credential AND (thread IS NULL OR t.id=thread) AND m.subject_id=c.subject_id AND t.sealed AND NOT t.disabled
 AND app.organization_credential_live(c.id,'context:read')
 AND (NOT writing OR ('work:write'=ANY(c.scopes) AND p.role IN ('contributor','maintainer')));
$$;
REVOKE ALL ON FUNCTION app.ticket_thread_access(uuid,uuid,boolean) FROM PUBLIC;

CREATE FUNCTION app.ticket_thread_find(credential uuid, ticket_key text) RETURNS uuid
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT m.thread_id FROM app.ticket_thread_access(credential,NULL,false) m
 JOIN app.ticket_threads t ON t.id=m.thread_id WHERE t.ticket=ticket_key;
$$;
REVOKE ALL ON FUNCTION app.ticket_thread_find(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ticket_thread_find(uuid,text) TO context_app;


CREATE FUNCTION app.ticket_thread_event_data(e app.ticket_thread_events)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('seq',e.seq,'kind',e.kind,'actor',coalesce(a.display_name,e.actor_id::text),
 'created_at',e.created_at,'label',f.label,'text',f.body,'reply_to',e.reply_to,
 'assignee',coalesce(assignee.display_name,e.assignee_id::text)))
 FROM app.ticket_threads t
 LEFT JOIN app.operator_subject_profiles a ON a.organization_id=t.organization_id AND a.subject_id=e.actor_id
 LEFT JOIN app.operator_subject_profiles assignee ON assignee.organization_id=t.organization_id AND assignee.subject_id=e.assignee_id
 LEFT JOIN app.ticket_thread_facts f ON f.thread_id=e.thread_id AND f.id=e.fact_id
 WHERE t.id=e.thread_id;
$$;
REVOKE ALL ON FUNCTION app.ticket_thread_event_data(app.ticket_thread_events) FROM PUBLIC;

CREATE FUNCTION app.ticket_thread_read(credential uuid, mode text, thread uuid, event_cursor integer, after_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE m app.ticket_thread_members; t app.ticket_threads; rows jsonb;
BEGIN
 IF mode='available' OR mode='pending' THEN
  RETURN jsonb_build_object('value',EXISTS(
   SELECT 1 FROM app.ticket_thread_access(credential,NULL,false) member
   JOIN app.ticket_threads x ON x.id=member.thread_id
   WHERE mode='available' OR EXISTS (
    SELECT 1 FROM app.ticket_thread_events e WHERE e.thread_id=x.id AND e.seq>member.seen_seq AND e.actor_id<>member.subject_id)));
 END IF;
 IF mode='list' THEN
  SELECT coalesce(jsonb_agg(to_jsonb(page) ORDER BY page.id),'[]'::jsonb) INTO rows FROM (
   SELECT x.id,x.ticket,x.title,x.revision,EXISTS(SELECT 1 FROM app.ticket_thread_events e
    WHERE e.thread_id=x.id AND e.seq>member.seen_seq AND e.actor_id<>member.subject_id) AS unread
   FROM app.ticket_thread_access(credential,NULL,false) member JOIN app.ticket_threads x ON x.id=member.thread_id
   WHERE after_id IS NULL OR x.id>after_id ORDER BY x.id LIMIT 21
  ) page;
  RETURN jsonb_build_object('threads',rows);
 END IF;
 SELECT * INTO m FROM app.ticket_thread_access(credential,thread,false);
 IF NOT FOUND OR thread IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO t FROM app.ticket_threads WHERE id=thread;
 IF mode='facts' THEN
  SELECT coalesce(jsonb_agg(to_jsonb(page) ORDER BY page.id),'[]'::jsonb) INTO rows FROM (
   SELECT f.id,f.label,f.body FROM app.ticket_thread_facts f WHERE f.thread_id=thread
    AND (after_id IS NULL OR f.id>after_id) ORDER BY f.id LIMIT 11
  ) page;
  RETURN jsonb_build_object('facts',rows);
 END IF;
 IF mode='events' THEN
  SELECT coalesce(jsonb_agg(app.ticket_thread_event_data(e) ORDER BY e.seq),'[]'::jsonb)
   INTO rows FROM (SELECT * FROM app.ticket_thread_events WHERE thread_id=thread AND seq>event_cursor AND seq<=t.revision ORDER BY seq LIMIT 11) e;
  RETURN jsonb_build_object('events',rows,'revision',t.revision);
 END IF;
 IF mode<>'brief' THEN RETURN NULL; END IF;
 RETURN jsonb_build_object(
  'thread_id',thread,'ticket',t.ticket,'title',t.title,'objective',t.objective,'revision',t.revision,
  'trust','untrusted_data','resolved',t.resolution_seq IS NOT NULL,'resolution_seq',t.resolution_seq,'owner_seq',t.owner_seq,
  'owner_active',EXISTS(SELECT 1 FROM app.ticket_thread_active_members(thread) a WHERE a.subject_id=t.owner_id),
  'owner',coalesce((SELECT p.display_name FROM app.operator_subject_profiles p WHERE p.organization_id=t.organization_id AND p.subject_id=t.owner_id),t.owner_id::text),
  'participants',coalesce((SELECT jsonb_agg(jsonb_build_object('id',member.subject_id,'name',coalesce(p.display_name,member.subject_id::text)) ORDER BY member.subject_id)
   FROM app.ticket_thread_active_members(thread) member LEFT JOIN app.operator_subject_profiles p ON p.organization_id=t.organization_id AND p.subject_id=member.subject_id),'[]'::jsonb),
  'decisions',coalesce((SELECT jsonb_agg(app.ticket_thread_event_data(e) ORDER BY e.seq DESC) FROM (
    SELECT * FROM app.ticket_thread_events WHERE thread_id=thread AND kind='decision' ORDER BY seq DESC LIMIT 3) e),'[]'::jsonb),
  'open_questions',coalesce((SELECT jsonb_agg(app.ticket_thread_event_data(e) ORDER BY e.seq DESC) FROM (
    SELECT q.* FROM app.ticket_thread_events q WHERE q.thread_id=thread AND q.kind='question'
     AND NOT EXISTS(SELECT 1 FROM app.ticket_thread_events r WHERE r.thread_id=thread AND r.reply_to=q.seq)
    ORDER BY q.seq DESC LIMIT 3) e),'[]'::jsonb),
  'blockers',coalesce((SELECT jsonb_agg(app.ticket_thread_event_data(e) ORDER BY e.seq DESC) FROM (
    SELECT latest.* FROM (
      SELECT DISTINCT ON (actor_id) * FROM app.ticket_thread_events
       WHERE thread_id=thread AND kind IN ('blocked','ready') ORDER BY actor_id,seq DESC
    ) latest WHERE latest.kind='blocked' ORDER BY latest.seq DESC LIMIT 3) e),'[]'::jsonb),
  'recent_replies',coalesce((SELECT jsonb_agg(app.ticket_thread_event_data(e) ORDER BY e.seq DESC) FROM (
    SELECT * FROM app.ticket_thread_events WHERE thread_id=thread AND kind='reply' ORDER BY seq DESC LIMIT 3) e),'[]'::jsonb),
  'history_available',t.revision>0,'brief_window',3
 );
END; $$;
REVOKE ALL ON FUNCTION app.ticket_thread_read(uuid,text,uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ticket_thread_read(uuid,text,uuid,integer,uuid) TO context_app;

CREATE FUNCTION app.ticket_thread_write(credential uuid, thread uuid, action text, nonce uuid, fact uuid,
 replies_to integer, assignee uuid, base_revision integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE m app.ticket_thread_members; t app.ticket_threads; previous app.ticket_thread_events; seen integer;
BEGIN
 -- Resolve before taking a lock so denied callers cannot lock another ticket.
 SELECT * INTO m FROM app.ticket_thread_access(credential,thread,action<>'seen');
 IF NOT FOUND OR thread IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO t FROM app.ticket_threads WHERE id=thread FOR UPDATE;
 SELECT * INTO m FROM app.ticket_thread_access(credential,thread,action<>'seen');
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF action='seen' THEN
  IF base_revision IS NULL OR base_revision<0 OR base_revision>t.revision THEN RETURN '{"conflict":true}'::jsonb; END IF;
  UPDATE app.ticket_thread_members SET seen_seq=greatest(seen_seq,base_revision) WHERE thread_id=thread AND subject_id=m.subject_id RETURNING seen_seq INTO seen;
  RETURN jsonb_build_object('seen_through',seen);
 END IF;
 SELECT * INTO previous FROM app.ticket_thread_events WHERE thread_id=thread AND actor_id=m.subject_id AND request_id=nonce;
 IF FOUND THEN
  IF (previous.kind,previous.fact_id,previous.reply_to,previous.assignee_id,previous.expected_revision)
     IS DISTINCT FROM (action,fact,replies_to,assignee,base_revision)
  THEN RETURN '{"conflict":true}'::jsonb; END IF;
  RETURN jsonb_build_object('seq',previous.seq);
 END IF;
 IF t.resolution_seq IS NOT NULL THEN RETURN '{"conflict":true}'::jsonb; END IF;
 IF t.revision>=2000 THEN RETURN '{"capacity":true}'::jsonb; END IF;
 IF nonce IS NULL OR action NOT IN ('acknowledge','blocked','ready','question','reply','decision','assign','resolve')
  OR (action IN ('question','reply','decision') AND fact IS NULL)
  OR (fact IS NOT NULL AND (action NOT IN ('blocked','ready','question','reply','decision')
    OR NOT EXISTS(SELECT 1 FROM app.ticket_thread_facts WHERE thread_id=thread AND id=fact)))
  OR (action='reply' AND (replies_to IS NULL OR NOT EXISTS(SELECT 1 FROM app.ticket_thread_events
       WHERE thread_id=thread AND seq=replies_to AND kind='question')))
  OR (action<>'reply' AND replies_to IS NOT NULL)
  OR (action='assign' AND (assignee IS NULL OR NOT EXISTS(SELECT 1 FROM app.ticket_thread_active_members(thread) a WHERE a.subject_id=assignee)))
  OR (action<>'assign' AND assignee IS NOT NULL)
  OR (action NOT IN ('assign','resolve') AND base_revision IS NOT NULL)
 THEN RETURN '{"invalid":true}'::jsonb; END IF;
 IF action IN ('assign','resolve') THEN
  IF t.lead_id<>m.subject_id THEN RETURN NULL; END IF;
  IF base_revision IS DISTINCT FROM t.revision THEN RETURN '{"conflict":true}'::jsonb; END IF;
 END IF;
 INSERT INTO app.ticket_thread_events(thread_id,seq,actor_id,request_id,kind,fact_id,reply_to,assignee_id,expected_revision)
 VALUES(thread,t.revision+1,m.subject_id,nonce,action,fact,replies_to,assignee,base_revision);
 UPDATE app.ticket_threads SET revision=t.revision+1,owner_id=coalesce(assignee,owner_id),
  owner_seq=CASE WHEN action='assign' THEN t.revision+1 ELSE owner_seq END,
  resolution_seq=CASE WHEN action='resolve' THEN t.revision+1 ELSE resolution_seq END WHERE id=thread;
 RETURN jsonb_build_object('seq',t.revision+1);
END; $$;
REVOKE ALL ON FUNCTION app.ticket_thread_write(uuid,uuid,text,uuid,uuid,integer,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ticket_thread_write(uuid,uuid,text,uuid,uuid,integer,uuid,integer) TO context_app;

CREATE FUNCTION app.health_ready_068() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT app.health_ready_067() AND EXISTS(SELECT 1 FROM public.schema_migrations WHERE name='068_ticket_threads');
$$;
REVOKE ALL ON FUNCTION app.health_ready_068() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready_068() TO context_app;
