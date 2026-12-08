import { TokenTree } from './TokenTree';
import { lazy, Suspense, useEffect, useState } from 'react';
import type { Snapshot } from './types';
import { Icon } from './Icons';
import { projectName, userName, clientName, credentialState, timeLabel } from './labels';
import HandoffDrafts from './HandoffDrafts';
const Insights = lazy(() => import('./Insights'));

export function ProjectsView({
  data,
  project,
  onExplore,
  onActivity,
}: {
  data: Snapshot;
  project: string;
  onExplore: (id: string) => void;
  onActivity: (id: string) => void;
}) {
  const [search, setSearch] = useState('');
  const projects = data.projects.filter(
    (p) =>
      (!project || p.id === project) &&
      projectName(data, p.id).toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <section className="directory">
      <div className="directory-toolbar">
        <span>{projects.length} projects in view</span>
        <label className="directory-search">
          <Icon name="search" size={16} />
          <input
            aria-label="Search projects"
            placeholder="Search projects…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
      </div>
      <div className="project-cards">
        {projects.map((p, i) => {
          const records = data.records.filter((r) => r.project_id === p.id);
          const sessions = data.sessions.filter((s) => s.project_id === p.id);
          const members = data.memberships?.filter((m) => m.project_id === p.id) ?? [];
          return (
            <article className="project-card" key={p.id}>
              <div className="project-card-top">
                <span className={`project-initial tone-${i % 4}`}>
                  <Icon name="project" size={23} />
                </span>
                <span className="tag">Project</span>
              </div>
              <h3>{projectName(data, p.id)}</h3>
              <div className="project-card-stats">
                <div>
                  <b>{records.length}</b>
                  <span>loaded memories</span>
                </div>
                <div>
                  <b>{members.length}</b>
                  <span>members</span>
                </div>
                <div>
                  <b>{sessions.length}</b>
                  <span>loaded project sessions</span>
                </div>
              </div>
              <div className="project-policy">
                <span>Sharing policy</span>
                <div>
                  <span className={p.share_contracts ? 'enabled' : ''}>Source contracts</span>
                  <span className={p.share_agent_contracts ? 'enabled' : ''}>Agent contracts</span>
                  <span className={p.share_reusable_context ? 'enabled' : ''}>Decisions</span>
                </div>
              </div>
              <div className="project-members">
                <Icon name="users" size={14} />
                <span>
                  {members.length
                    ? members
                        .slice(0, 3)
                        .map((m) => userName(data, m.subject_id))
                        .join(', ')
                    : 'No loaded memberships'}
                  {members.length > 3 ? ` +${members.length - 3}` : ''}
                </span>
              </div>
              <div className="project-actions">
                <button onClick={() => onExplore(p.id)}>
                  Explore context
                  <Icon name="arrow" size={14} />
                </button>
                <button
                  onClick={() => onActivity(p.id)}
                  aria-label={`Activity for ${projectName(data, p.id)}`}
                >
                  <Icon name="activity" size={16} />
                </button>
              </div>
            </article>
          );
        })}
      </div>
      {!projects.length && (
        <div className="empty">No matching projects in the loaded snapshot.</div>
      )}
    </section>
  );
}

export function PeopleView({ data, project }: { data: Snapshot; project: string }) {
  const [search, setSearch] = useState('');
  const [validOnly, setValidOnly] = useState(false);
  const [pending, setPending] = useState(0);
  useEffect(() => {
    const refresh = async () => {
      try {
        const response = await fetch('/admin/access-requests', { cache: 'no-store' });
        if (response.ok) {
          const { requests } = (await response.json()) as { requests: { state: string }[] };
          setPending(requests.filter((request) => request.state === 'pending').length);
        }
      } catch {
        // The directory stays usable while the control service is offline.
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const term = search.trim().toLowerCase();
  const memberships = data.memberships?.filter((m) => !project || m.project_id === project) ?? [];
  const credentials = data.credentials ?? [];
  const legacy = data.sessions.filter(
    (s) => !s.organization_credential_id && (!project || s.project_id === project),
  );
  const users = (data.users ?? []).filter((u) => {
    const projects = memberships.filter((m) => m.subject_id === u.id);
    if (project && !projects.length) return false;
    return [
      userName(data, u.id),
      u.display_name,
      ...projects.map((m) => projectName(data, m.project_id)),
      ...legacy.filter((s) => s.subject_id === u.id).map((s) => clientName(s.client_family)),
      ...credentials
        .filter((c) => c.subject_id === u.id)
        .flatMap((c) => [c.name, ...c.connections.map((h) => clientName(h.client_family))]),
    ]
      .join(' ')
      .toLowerCase()
      .includes(term);
  });
  const visiblePeople = new Set(users.map((u) => u.id));
  const namedCount = credentials.filter((c) => visiblePeople.has(c.subject_id)).length;
  const sessions = legacy.filter(
    (s) =>
      (!validOnly || credentialState(s) === 'Valid') &&
      (visiblePeople.has(s.subject_id) ||
        `${userName(data, s.subject_id)} ${clientName(s.client_family)} ${projectName(data, s.project_id)}`
          .toLowerCase()
          .includes(term)),
  );
  return (
    <>
      <div className="directory-toolbar">
        <span>
          {users.length} people · {namedCount} named tokens
        </span>
        <label className="directory-search">
          <Icon name="search" size={16} />
          <input
            aria-label="Search people and agents"
            placeholder="Search people, agents or projects…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <a className="onboarding-link" href="#credentials">
          {pending
            ? `${pending} pending access ${pending === 1 ? 'request' : 'requests'}`
            : 'Onboard a teammate'}{' '}
          <Icon name="arrow" size={14} />
        </a>
      </div>
      <HandoffDrafts />
      <div className="people-cards">
        {users.map((u) => {
          const name = userName(data, u.id);
          const access = memberships.filter((m) => m.subject_id === u.id);
          const named = credentials.filter((c) => c.subject_id === u.id);
          return (
            <article className="person-card" key={u.id}>
              <span className="person-avatar">
                {u.display_name
                  ? name
                      .split(' ')
                      .map((n) => n[0])
                      .slice(0, 2)
                      .join('')
                  : '?'}
              </span>
              <div>
                <h3>{name}</h3>
                <p>
                  {u.identity_provider === 'gitlab'
                    ? `GitLab · ${u.provider_host ?? 'mapped account'}`
                    : u.username
                      ? 'Local pilot identifier'
                      : 'Identifier not supplied'}
                </p>
                <small>
                  {u.disabled
                    ? 'Disabled subject'
                    : u.display_name
                      ? 'Operator-managed identity'
                      : 'Role-based label · name not supplied'}
                </small>
                <p>
                  {u.observed_projects ?? 0} projects observed · {u.published_records ?? 0} context
                  records authored
                </p>
                {Boolean(u.mapped_gitlab_ids?.length) && (
                  <small>
                    Source-verified GitLab IDs: {u.mapped_gitlab_ids!.join(', ')} · mappings do not
                    authenticate the bearer
                  </small>
                )}
                {u.last_activity_at && (
                  <small>Last activity {new Date(u.last_activity_at).toLocaleString()}</small>
                )}
              </div>
              <span className="count-chip">
                {named.length} named · {legacy.filter((s) => s.subject_id === u.id).length} legacy
              </span>
              <div className="person-token-tree">
                <h4>Project access</h4>
                {access.length ? (
                  <ul className="person-access">
                    {access.map((m) => (
                      <li key={m.project_id}>
                        {projectName(data, m.project_id)} <span>· {m.role}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>No project memberships in this snapshot.</p>
                )}
                {named.map((c) => (
                  <TokenTree key={c.id} credential={c} data={data} />
                ))}
              </div>
            </article>
          );
        })}
      </div>
      {!users.length && <p className="empty">No people match this search and project filter.</p>}
      <section className="table-panel">
        <div className="table-title">
          <h2>
            <Icon name="agent" size={17} />
            Legacy project credentials & activity
          </h2>
          <label className="checkbox-filter">
            <input
              type="checkbox"
              checked={validOnly}
              onChange={(e) => setValidOnly(e.target.checked)}
            />
            Valid only
          </label>
        </div>
        <div className="table-scroll">
          <table className="people-table">
            <thead>
              <tr>
                {[
                  'Owner / harness',
                  'Project / role',
                  'Issued',
                  'Last observed',
                  'Expires',
                  'Credential',
                ].map((x) => (
                  <th key={x}>{x}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => (
                <tr key={s.id}>
                  <td>
                    <b>{userName(data, s.subject_id)}</b>
                    <small>{clientName(s.client_family)}</small>
                    <details className="references">
                      <summary>Connection details</summary>
                      <dl>
                        <dt>Authentication</dt>
                        <dd>{s.oidc ? 'OIDC' : 'Operator-issued bearer'}</dd>
                        <dt>First observed</dt>
                        <dd>{timeLabel(s.first_seen)}</dd>
                        <dt>Network / device</dt>
                        <dd>Not collected</dd>
                        <dt>Permission scopes</dt>
                        <dd>{s.scopes?.join(', ') ?? 'Not available'}</dd>
                        <dt>Session ID</dt>
                        <dd>{s.id}</dd>
                      </dl>
                    </details>
                  </td>
                  <td>
                    {projectName(data, s.project_id)}
                    <small>{s.role ?? 'Role unavailable'}</small>
                  </td>
                  <td>{timeLabel(s.created_at)}</td>
                  <td>{timeLabel(s.last_seen)}</td>
                  <td>{timeLabel(s.expires_at)}</td>
                  <td>
                    <span className={`pill ${credentialState(s) === 'Valid' ? 'ok' : 'denied'}`}>
                      {credentialState(s)}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!sessions.length && <div className="empty">No matching sessions in this snapshot.</div>}
      </section>
      <p className="view-footnote">
        A valid credential is not a connected socket. Harness names are client-reported. Directory
        profiles label credential owners; they do not attest the person holding a bearer.
      </p>
    </>
  );
}

export function SystemView({ data }: { data: Snapshot }) {
  const panels = [
    {
      icon: 'system' as const,
      title: 'Collector',
      rows: [
        ['Workspace', data.organization_name ?? 'Unnamed organization'],
        ['Generated', timeLabel(data.generated_at)],
        ['Collection interval', '10 seconds'],
        ['Dashboard refresh', '15 seconds'],
        ['Data window', `${data.window_hours}-hour totals · latest 200 events`],
        [
          'Truncation',
          data.truncated
            ? 'Snapshot is bounded; some data is omitted'
            : 'No collector truncation reported',
        ],
      ],
    },
    {
      icon: 'shield' as const,
      title: 'Administration boundary',
      rows: [
        ['Access', 'Separate operator session'],
        ['Network', 'Loopback service with optional authenticated HTTPS gateway'],
        ['Dashboard', 'Metadata views and optional credential controls'],
        ['Directory', 'Operator-managed usernames · no email collection'],
        ['Context bodies', 'Not fetched by this console'],
        ['Identity confidence', 'Credential owner labels; no human attestation'],
      ],
    },
    {
      icon: 'agent' as const,
      title: 'Connection visibility',
      rows: [
        ['Observed', 'MCP / REST operation metadata'],
        ['Harness', 'Client-reported family'],
        ['Session timing', 'Issued, first/last observed, expiry and revocation'],
        ['Network address', 'Not collected'],
        ['Device / location', 'Not collected'],
        ['Coverage', 'Authenticated operations; not a complete security ledger'],
      ],
    },
  ];
  return (
    <div className="system-panels">
      {panels.map((panel) => (
        <article className="system-card" key={panel.title}>
          <h3>
            <Icon name={panel.icon} size={20} />
            {panel.title}
          </h3>
          <dl>
            {panel.rows.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </article>
      ))}
    </div>
  );
}

export function MemoryView({ data, project }: { data: Snapshot; project: string }) {
  const projects = data.projects.filter((item) => !project || item.id === project);
  const sync = data.memory_sync;
  const syncEntries =
    sync?.entries.filter((entry) => !project || entry.project_id === project) ?? [];
  const syncLabels = {
    synced: 'Synced',
    unchanged: 'Current',
    needs_review: 'Review needed',
    source_unavailable: 'Source unavailable',
    held: 'Held by policy',
    failed: 'Could not verify',
  };
  return (
    <>
      <div className="system-panels">
        {data.memory_totals ? (
          projects.map((item) => {
            const counts = data.memory_totals?.find((row) => row.project_id === item.id);
            return (
              <article className="system-card" key={item.id}>
                <h3>{item.name}</h3>
                <dl>
                  <div>
                    <dt>Active memories</dt>
                    <dd>{counts?.active ?? 0}</dd>
                  </div>
                  <div>
                    <dt>Proposed</dt>
                    <dd>{counts?.proposed ?? 0}</dd>
                  </div>
                  <div>
                    <dt>Added in the last seven days</dt>
                    <dd>{counts?.added_week ?? 0}</dd>
                  </div>
                  <div>
                    <dt>Last added</dt>
                    <dd>{counts?.last_added ? timeLabel(counts.last_added) : 'None recorded'}</dd>
                  </div>
                </dl>
              </article>
            );
          })
        ) : (
          <p className="run-note">Waiting for the collector to report memory counts.</p>
        )}
        {!project && data.ticket_totals && (
          <article className="system-card">
            <h3>Ticket coordination</h3>
            <dl>
              <div>
                <dt>Open threads</dt>
                <dd>{data.ticket_totals.open}</dd>
              </div>
              <div>
                <dt>Resolved threads</dt>
                <dd>{data.ticket_totals.resolved}</dd>
              </div>
              <div>
                <dt>Recorded updates</dt>
                <dd>{data.ticket_totals.events}</dd>
              </div>
            </dl>
          </article>
        )}
      </div>
      {sync ? (
        <section className="table-panel">
          <div className="section-heading">
            <div>
              <h3>Memory sync</h3>
              <p>Last checked {timeLabel(sync.checked_at)}</p>
              <p>Source review and saved records are tracked separately.</p>
              {sync.discovery
                .filter((group) => !project || group.project_id === project)
                .map((group) => (
                  <p key={group.project_id + group.harness}>
                    {projects.find((item) => item.id === group.project_id)?.name} · {group.harness}{' '}
                    ·{' '}
                    {group.available
                      ? group.unreviewed +
                        ' unreviewed sources' +
                        (group.reviewed ? ' · ' + group.reviewed + ' reviewed and kept local' : '')
                      : 'Source inventory unavailable'}
                  </p>
                ))}
            </div>
          </div>
          {syncEntries.length ? (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Memory</th>
                    <th>Source</th>
                    <th>Project</th>
                    <th>Status</th>
                    <th>Last sync</th>
                  </tr>
                </thead>
                <tbody>
                  {syncEntries.map((entry) => (
                    <tr key={entry.id}>
                      <td>{entry.title}</td>
                      <td>{entry.harness}</td>
                      <td>{projects.find((item) => item.id === entry.project_id)?.name}</td>
                      <td>
                        {syncLabels[entry.status]}
                        {entry.version ? ' · v' + entry.version : ''}
                      </td>
                      <td>{entry.synced_at ? timeLabel(entry.synced_at) : 'No sync recorded'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="empty">No memory sync entries in the selected scope.</p>
          )}
        </section>
      ) : (
        <section className="table-panel">
          <div className="table-title">
            <h3>Memory sync</h3>
          </div>
          <p className="empty">The collector has no memory sync report available.</p>
        </section>
      )}
    </>
  );
}

export function OverviewView({
  data,
  project,
  onExplore,
  onActivity,
}: {
  data: Snapshot;
  project: string;
  onExplore: (id: string) => void;
  onActivity: (id: string) => void;
}) {
  const records = data.records.filter((r) => !project || r.project_id === project);
  const sessions = data.sessions.filter((s) => !project || s.project_id === project);
  const cards = [
    [
      'project',
      'Projects in view',
      data.projects.filter((p) => !project || p.id === project).length,
    ],
    ['memory', 'Loaded memories', records.length],
    [
      'users',
      'Directory entries',
      data.users?.filter(
        (u) =>
          !project ||
          data.memberships?.some((m) => m.subject_id === u.id && m.project_id === project),
      ).length ?? 0,
    ],
    ['agent', 'Loaded project sessions', sessions.length],
  ] as const;
  return (
    <>
      <section className="overview-hero">
        <div>
          <span className="eyebrow">THE WORKSPACE AT A GLANCE</span>
          <h2>
            Shared knowledge.
            <br />
            <em>A wider perspective.</em>
          </h2>
          <p>Explore the projects, people and agents building context together.</p>
          <button onClick={() => onExplore(project)}>
            Open the context atlas
            <Icon name="arrow" size={16} />
          </button>
        </div>
        <div className="overview-constellation" aria-hidden="true">
          <div className="constellation-ring ring-a" />
          <div className="constellation-ring ring-b" />
          <span className="planet main-planet">
            <Icon name="memory" size={30} />
          </span>
          <span className="planet planet-a">
            <Icon name="project" size={21} />
          </span>
          <span className="planet planet-b">
            <Icon name="agent" size={19} />
          </span>
          <span className="planet planet-c">
            <Icon name="users" size={17} />
          </span>
        </div>
      </section>
      <div className="workspace-counts">
        {cards.map(([icon, label, value]) => (
          <div key={label}>
            <Icon name={icon} size={18} />
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        ))}
      </div>
      <Suspense fallback={<div className="loading-panel">Loading activity insights…</div>}>
        <Insights data={data} project={project} />
      </Suspense>
      <div className="section-heading">
        <div>
          <h2>Your projects</h2>
          <p>Loaded context and sharing policies, organized by name.</p>
        </div>
      </div>
      <ProjectsView data={data} project={project} onExplore={onExplore} onActivity={onActivity} />
    </>
  );
}
