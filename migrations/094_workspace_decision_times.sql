-- Preserve the operator-only function grants and project scope.
CREATE OR REPLACE FUNCTION app.control_workspace_reviews() RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',p.id,'name',p.name,'repository',p.workspace_repository,
   'decided_at',p.workspace_decided_at,'created_at',p.workspace_created_at,'review_by',p.workspace_created_at+interval '720 hours',
   'status',CASE p.workspace_decision WHEN 'approve' THEN 'approved' WHEN 'decline' THEN 'declined'
     ELSE CASE WHEN p.workspace_created_at+interval '720 hours'>statement_timestamp() THEN 'provisional' ELSE 'overdue' END END)
 FROM app.projects p WHERE p.organization_id=app.control_organization() AND p.workspace_repository IS NOT NULL
 ORDER BY p.workspace_decision IS NULL DESC,p.workspace_created_at,p.id;
$$;
