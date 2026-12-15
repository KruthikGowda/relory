export type CredentialMetadata = {
  id: string;
  name: string;
  subject_id: string;
  created_at: string;
  expires_at: string;
  renew_until?: string | null;
  revoked_at: string | null;
  scopes: string[];
  include_future_projects: boolean;
  connections: { client_family: string; calls: number; first_seen: string; last_seen: string }[];
  projects: { id: string; name: string; calls: number; last_seen: string | null }[];
};
export type Activity = {
  id: string;
  project_id: string;
  subject_id: string;
  session_id: string;
  operation: string;
  transport: string;
  outcome: string;
  client_family: string;
  input_bytes: number;
  output_bytes: number;
  duration_ms: number;
  created_at: string;
  records: { id: string; provider_project_id: string; version: number }[];
};
export type Snapshot = {
  memory_sync?: {
    checked_at: string;
    discovery: {
      project_id: string;
      harness: 'Claude' | 'Codex' | 'Sensei';
      available: boolean;
      unreviewed: number;
      reviewed?: number;
    }[];
    entries: {
      id: string;
      project_id: string;
      harness: 'Claude' | 'Codex' | 'Sensei';
      title: string;
      status: 'synced' | 'unchanged' | 'needs_review' | 'source_unavailable' | 'held' | 'failed';
      record_id?: string;
      version?: number;
      synced_at?: string;
    }[];
  };
  memory_totals?: {
    project_id: string;
    active: number;
    proposed: number;
    added_week: number;
    last_added: string | null;
  }[];
  project_memory_retained?: boolean;
  review_counts?: { projects: number; overdue: number; access: number };
  ticket_totals?: { open: number; resolved: number; events: number };
  credentials?: CredentialMetadata[];
  observations?: {
    status: 'available' | 'unavailable';
    generated_at?: string;
    runs: {
      id: string;
      project_id: string;
      subject_id: string;
      credential_id: string;
      harness: 'claude_desktop_code' | 'codex_cli';
      label: string;
      started_at: string;
      finished_at: string | null;
      status: 'running' | 'completed' | 'failed' | 'awaiting_review';
      usage: {
        input_tokens: number;
        cache_read_tokens: number | null;
        cache_write_tokens: number | null;
        output_tokens: number;
        reasoning_tokens: number | null;
        accounting_units: number;
      } | null;
    }[];
  };
  work_leases?: {
    created_at?: string | null;
    id: string;
    project_id: string;
    session_id: string;
    paths: string[];
    version: number;
    expires_at: string;
    finished_at: string | null;
  }[];
  generated_at: string;
  organization_id: string;
  organization_name?: string;
  users?: {
    id: string;
    display_name: string | null;
    username?: string | null;
    identity_provider?: 'local' | 'gitlab' | null;
    provider_host?: string | null;
    provider_user_id?: string | null;
    disabled: boolean;
    profile_updated_at: string | null;
    observed_projects?: number;
    published_records?: number;
    last_activity_at?: string | null;
    mapped_gitlab_ids?: string[];
  }[];
  memberships?: { project_id: string; subject_id: string; role: string }[];
  connection_metadata?: { network_address: string; device: string; identity: string };
  window_hours: number;
  truncated: boolean;
  coverage?: { records_truncated: boolean; events_truncated: boolean };
  knowledge_coverage?: {
    project_id: string;
    eligible: number;
    indexed: number;
    linked: number;
    mapped: number;
    structured: number;
    accepted: number;
    contracts: number;
    decisions: number;
    expiring: number;
  }[];
  totals: {
    requests: number;
    failures: number;
    published_bytes: string;
    retrieved_bytes: string;
  };
  projects: {
    id: string;
    name?: string;
    share_contracts?: boolean;
    share_agent_contracts?: boolean;
    share_reusable_context?: boolean;
  }[];
  dependencies: { consumer_project_id: string; provider_project_id: string }[];
  records: {
    id: string;
    project_id: string;
    kind: string;
    state: string;
    audience: string;
    current_version: number;
    readable?: boolean;
    title?: string;
    created_by?: string;
    created_at?: string;
  }[];
  sessions: {
    id: string;
    project_id: string;
    subject_id: string;
    expires_at: string;
    revoked_at: string | null;
    last_seen: string | null;
    first_seen?: string | null;
    created_at?: string;
    role?: string | null;
    scopes?: string[];
    oidc?: boolean;
    source_publisher?: boolean;
    client_family: string | null;
    organization_credential_id?: string | null;
  }[];
  events: Activity[];
};
