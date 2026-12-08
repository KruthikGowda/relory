ALTER TABLE app.work_leases
  ADD COLUMN announce_idempotency_hash text,
  ADD COLUMN announce_request_hash text,
  ADD CONSTRAINT work_lease_announce_idempotency_pair CHECK (
    (announce_idempotency_hash IS NULL AND announce_request_hash IS NULL)
    OR (
      announce_idempotency_hash IS NOT NULL
      AND announce_request_hash IS NOT NULL
      AND announce_idempotency_hash ~ '^[a-f0-9]{64}$'
      AND announce_request_hash ~ '^[a-f0-9]{64}$'
    )
  );

CREATE UNIQUE INDEX work_leases_announce_idempotency
  ON app.work_leases(project_id,session_id,announce_idempotency_hash)
  WHERE announce_idempotency_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='047_idempotent_work_announcement'
    )
    AND EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='046_gitlab_only_provider_credentials'
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid='app.source_registry'::regclass
        AND conname='source_provider_credentials_gitlab_only' AND convalidated
    )
    AND to_regclass('app.work_leases_announce_idempotency') IS NOT NULL
    AND to_regclass('app.projects') IS NOT NULL
    AND to_regclass('app.sessions') IS NOT NULL
    AND to_regclass('app.records') IS NOT NULL
    AND to_regclass('app.record_versions') IS NOT NULL
    AND to_regclass('app.context_change_fanout_outbox') IS NOT NULL
    AND to_regprocedure('app.worker_dispatch_context_fanout(uuid,integer,integer)') IS NOT NULL
    AND to_regprocedure('app.worker_context_fanout_backlog(uuid)') IS NOT NULL
    AND to_regprocedure('app.project_shared_context_delivery()') IS NOT NULL
    AND to_regprocedure('app.project_agent_contract_sharing_enabled()') IS NOT NULL
    AND to_regprocedure('app.can_auto_accept_agent_contract(uuid)') IS NOT NULL
    AND to_regprocedure('app.search_project_ids()') IS NOT NULL
    AND to_regprocedure('app.consume_rate_limit(text,integer,integer)') IS NOT NULL
    AND to_regprocedure('app.project_source_context_access()') IS NOT NULL
    AND to_regprocedure('app.project_source_reconciliation_status()') IS NOT NULL
    AND to_regprocedure('app.worker_record_gitlab_snapshot(uuid,text,boolean)') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema='app' AND table_name='projects' AND column_name='share_agent_contracts'
    );
$$;
REVOKE ALL ON FUNCTION app.health_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.health_ready() TO context_app;
