CREATE OR REPLACE FUNCTION app.health_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT EXISTS (
      SELECT 1 FROM public.schema_migrations WHERE name='045_agent_contract_readiness'
    )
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
