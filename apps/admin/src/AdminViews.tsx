import { TokenTree } from './TokenTree';
import { useEffect, useState } from 'react';
import type { Snapshot } from './types';
import { Icon } from './Icons';
import { projectName, userName, clientName, credentialState, timeLabel } from './labels';
import { workspaceHref } from './workspace-route';
import HandoffDrafts from './HandoffDrafts';
import { ProjectSharing } from './ProjectSharing';
import { ExplorationControls } from './ExplorationControls';
import WorkspaceReviews from './WorkspaceReviews';
import HandoffAccessControls from './HandoffAccessControls';
import './secondary-views.css';

export function ProjectsView({
  data,
  project,
  onChanged,
}: {
  data: Snapshot;
  project: string;
  onChanged: () => void;
}) {
  const [search, setSearch] = useState('');
  const projects = data.projects.filter(
    (p) =>
      (!project || p.id === project) &&
      projectName(data, p.id).toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <section className="directory journey-projects">
      <WorkspaceReviews key={`reviews-${project}`} project={project} onChanged={onChanged} />
      <HandoffAccessControls key={project} data={data} project={project} />
      <div className="directory-toolbar">
        <div>
          <h2>Project directory</h2>
          <span>
            {projects.length} {projects.length === 1 ? 'project' : 'projects'} in view
          </span>
        </div>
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
        {projects.map((p) => {
          const memories = data.memory_totals?.find((entry) => entry.project_id === p.id);
          const sessions = data.sessions.filter((s) => s.project_id === p.id);
          const members = data.memberships?.filter((m) => m.project_id === p.id) ?? [];
          return (
            <article className="project-card" key={p.id}>
              <div className="project-card-top">
                <span className="project-initial">
                  <Icon name="project" size={20} />
                </span>
                <h3>{projectName(data, p.id)}</h3>
              </div>
              <div className="project-card-stats">
                <div>
                  <b>{data.memory_totals ? (memories?.active ?? 0) : '—'}</b>
                  <span>active records</span>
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
                <a className="link-button" href={workspaceHref('memory', p.id)}>
                  Browse context <Icon name="arrow" size={16} />
                </a>
                <a
                  className="link-button secondary"
                  href={workspaceHref('people', p.id)}
                  aria-label={`Members for ${projectName(data, p.id)}`}
                >
                  Members
                </a>
                <a
                  className="link-button secondary"
                  href={workspaceHref('activity', p.id)}
                  aria-label={`Activity for ${projectName(data, p.id)}`}
                >
                  Activity
                </a>
                <a
                  className="link-button secondary"
                  href={workspaceHref('atlas', p.id)}
                  aria-label={`Atlas for ${projectName(data, p.id)}`}
                >
                  Atlas
                </a>
              </div>
            </article>
          );
        })}
      </div>
      {!projects.length && (
        <div className="empty secondary-empty">
          <p>{search ? 'No projects match this search.' : 'No projects in the loaded snapshot.'}</p>
          {search && (
            <button type="button" onClick={() => setSearch('')}>
              Clear search
            </button>
          )}
        </div>
      )}
      <section className="journey-project-controls" aria-label="Project sharing and exploration">
        <h2>Sharing and exploration</h2>
        <ProjectSharing data={data} project={project} />
        <ExplorationControls data={data} project={project} />
      </section>
    </section>
  );
}

export function PeopleView({ data, project }: { data: Snapshot; project: string }) {
  const [search, setSearch] = useState('');
  const [validOnly, setValidOnly] = useState(true);
  const [pending, setPending] = useState<number | null>(null);
  const [requestError, setRequestError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const response = await fetch('/admin/access-requests', { cache: 'no-store' });
        if (!response.ok) throw new Error('Access requests unavailable');
        const { requests } = (await response.json()) as {
          requests: { state: string; approval_needs_repair?: boolean }[];
        };
        if (active) {
          setPending(
            requests.filter(
              (request) => request.state === 'pending' || request.approval_needs_repair,
            ).length,
          );
          setRequestError(false);
        }
      } catch {
        if (active) {
          setPending(null);
          setRequestError(true);
        }
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [retry]);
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
      u.username,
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
  const active = (c: (typeof credentials)[number]) =>
    !c.revoked_at &&
    Date.parse(c.expires_at) > Date.now() &&
    !data.users?.find((u) => u.id === c.subject_id)?.disabled;
  const namedCount = credentials.filter((c) => visiblePeople.has(c.subject_id) && active(c)).length;
  const nameCounts = new Map<string, number>();
  for (const user of data.users ?? []) {
    const key = userName(data, user.id).trim().toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  const sessions = legacy.filter(
    (s) =>
      (!validOnly || credentialState(s) === 'Valid') &&
      (visiblePeople.has(s.subject_id) ||
        `${userName(data, s.subject_id)} ${clientName(s.client_family)} ${projectName(data, s.project_id)}`
          .toLowerCase()
          .includes(term)),
  );
  return (
    <section className="journey-people secondary-views">
      <div className="journey-onboarding">
        <div>
          <h2>Teammate onboarding</h2>
          <p>
            {pending === null
              ? requestError
                ? 'Review organization-wide access requests and profile matches.'
                : 'Checking organization-wide access requests…'
              : pending
                ? `${pending} ${pending === 1 ? 'request needs' : 'requests need'} attention across the organization. Check for an existing profile before approving.`
                : 'No requests need review across the organization.'}
          </p>
          {requestError && (
            <p role="status">
              Request count unavailable.{' '}
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setRequestError(false);
                  setRetry((n) => n + 1);
                }}
              >
                Retry
              </button>
            </p>
          )}
        </div>
        <a className="link-button" href={workspaceHref('credentials', project)}>
          {pending ? 'Review access requests' : 'Open access requests'}
          <Icon name="arrow" size={15} />
        </a>
      </div>
      <div className="directory-toolbar">
        <div>
          <h2>People &amp; agents</h2>
          <span>
            {users.length} {users.length === 1 ? 'person' : 'people'} in view · {namedCount} active{' '}
            {namedCount === 1 ? 'token' : 'tokens'}
          </span>
        </div>
        <label className="directory-search">
          <Icon name="search" size={16} />
          <input
            aria-label="Search people and agents"
            placeholder="Search people, agents or projects…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
      </div>
      <div className="people-cards">
        {users.map((u) => {
          const name = userName(data, u.id);
          const duplicateName = (nameCounts.get(name.trim().toLowerCase()) ?? 0) > 1;
          const access = memberships.filter((m) => m.subject_id === u.id);
          const named = credentials.filter((c) => c.subject_id === u.id);
          const current = named.filter(active);
          const history = named.filter((c) => !active(c));
          const legacyForPerson = legacy.filter((s) => s.subject_id === u.id);
          const clients = [
            ...new Set(
              [
                ...current.flatMap((c) => c.connections.map((h) => h.client_family)),
                ...legacyForPerson
                  .filter((s) => credentialState(s) === 'Valid')
                  .map((s) => s.client_family),
              ].filter((family) => Boolean(family) && family !== 'unknown'),
            ),
          ];
          return (
            <article className="person-card" key={u.id}>
              <span className="person-avatar">
                <Icon name="person" size={22} />
              </span>
              <div>
                <h3>{name}</h3>
                {u.username && u.username !== name && <small>@{u.username}</small>}
                {duplicateName && (
                  <small className="profile-warning">
                    <Icon name="warning" size={14} /> Matching display name · verify profile {u.id}
                  </small>
                )}
                {u.disabled && <span className="status-pill warning">Disabled</span>}
                {u.identity_provider === 'gitlab' && (
                  <small>GitLab{u.provider_host ? ` · ${u.provider_host}` : ''}</small>
                )}
                <p>
                  {u.observed_projects ?? 0} projects observed · {u.published_records ?? 0} context
                  records authored
                </p>
                {Boolean(u.mapped_gitlab_ids?.length) && (
                  <small>Source-verified GitLab IDs: {u.mapped_gitlab_ids!.join(', ')}</small>
                )}
                {u.last_activity_at && (
                  <small>Last activity {new Date(u.last_activity_at).toLocaleString()}</small>
                )}
              </div>
              <span className="count-chip">
                {current.length} active {current.length === 1 ? 'token' : 'tokens'}
              </span>
              <div className="person-token-tree">
                <h4>Clients with observed activity</h4>
                <p>
                  {clients.length
                    ? clients.map(clientName).join(' · ')
                    : 'No client activity on current credentials.'}
                </p>
                <h4>Project access</h4>
                {access.length ? (
                  <ul className="person-access">
                    {access.map((m) => (
                      <li key={m.project_id}>
                        {projectName(data, m.project_id)}{' '}
                        <span className="role-label">{m.role}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>No project memberships in this snapshot.</p>
                )}
                {current.map((c) => (
                  <TokenTree key={c.id} credential={c} data={data} />
                ))}
                {history.length > 0 && (
                  <details className="credential-history">
                    <summary>
                      {history.length} expired or revoked{' '}
                      {history.length === 1 ? 'token' : 'tokens'}
                    </summary>
                    {history.map((c) => (
                      <TokenTree key={c.id} credential={c} data={data} />
                    ))}
                  </details>
                )}
              </div>
            </article>
          );
        })}
      </div>
      {!users.length && (
        <div className="empty secondary-empty">
          <p>
            {search
              ? 'No people match this search in the current scope.'
              : 'No people in this scope.'}
          </p>
          {search && (
            <button type="button" onClick={() => setSearch('')}>
              Clear search
            </button>
          )}
          {!search && project && <a href={workspaceHref('people')}>View all people</a>}
        </div>
      )}
      <HandoffDrafts />
      <details className="table-panel">
        <summary>
          Legacy project credentials and activity ({sessions.length} of {legacy.length})
        </summary>
        <div className="table-title">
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
                      <summary>
                        <Icon name="chevron" size={14} /> Connection details
                      </summary>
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
      </details>
      <p className="view-footnote">
        Harness names are client-reported. Recent requests show observed activity.
      </p>
    </section>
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
        ['Dashboard refresh', 'Every 15 seconds when auto-refresh is on'],
        ['Data window', `${data.window_hours}-hour totals · up to 200 events and 400 records`],
        [
          'Truncation',
          data.coverage
            ? [
                data.coverage.records_truncated ? 'Records limited' : 'Records within limit',
                data.coverage.events_truncated ? 'Events limited' : 'Events within limit',
              ].join(' · ')
            : data.truncated
              ? 'Snapshot is bounded; some data is omitted'
              : 'Detailed coverage unavailable',
        ],
      ],
    },
    {
      icon: 'shield' as const,
      title: 'Administration boundary',
      rows: [
        ['Access', 'Separate operator session'],
        ['Network', 'Loopback service with optional authenticated HTTPS gateway'],
        ['Dashboard', 'Metadata views, on-demand record reading and optional credential controls'],
        ['Directory', 'Operator-managed usernames · no email collection'],
        ['Context bodies', 'Available on demand for readable records'],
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
    <section className="secondary-views secondary-system">
      <div className="secondary-intro">
        <h2>Collector and access details</h2>
        <p>Check snapshot coverage and the limits of the activity data shown here.</p>
      </div>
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
    </section>
  );
}

const displayNumber = new Intl.NumberFormat('en');

export function OverviewView({ data }: { data: Snapshot }) {
  const counts = data.memory_totals;
  const byProject = new Map(counts?.map((entry) => [entry.project_id, entry]));
  const growth = data.projects.toSorted(
    (a, b) => (byProject.get(b.id)?.added_week ?? 0) - (byProject.get(a.id)?.added_week ?? 0),
  );
  const metrics = [
    {
      label: 'Active records',
      icon: 'memory',
      value: counts?.reduce((total, row) => total + row.active, 0),
    },
    {
      label: 'Added in 7 days',
      icon: 'upload',
      value: counts?.reduce((total, row) => total + row.added_week, 0),
    },
    {
      label: `Operations in ${data.window_hours} hours`,
      icon: 'activity',
      value: data.totals.requests,
    },
    {
      label: 'Open ticket threads',
      icon: 'messages',
      value: data.ticket_totals?.open,
      detail: data.ticket_totals
        ? `${data.ticket_totals.resolved} resolved · ${data.ticket_totals.events} recorded updates`
        : undefined,
    },
  ] as const;
  return (
    <section className="journey-overview secondary-views">
      <div className="journey-start">
        <a href={workspaceHref('credentials')}>
          <span className="journey-icon">
            <Icon name="key" size={20} />
          </span>
          <span>
            <strong>Review access requests</strong>
            <small>Onboard teammates and manage credentials</small>
          </span>
          <Icon name="arrow" size={17} />
        </a>
        <a href={workspaceHref('projects')}>
          <span className="journey-icon">
            <Icon name="project" size={20} />
          </span>
          <span>
            <strong>Open project directory</strong>
            <small>Inspect project context and membership</small>
          </span>
          <Icon name="arrow" size={17} />
        </a>
      </div>
      <div className="secondary-intro">
        <h2 className="journey-heading">Workspace summary</h2>
        <p>Organization totals and recent changes across projects.</p>
      </div>
      <div className="metrics">
        {metrics.map((metric) => (
          <article className="metric" key={metric.label}>
            <span className="metric-heading">
              {metric.label}
              <span className="metric-icon">
                <Icon name={metric.icon} size={17} />
              </span>
            </span>
            <strong>
              {metric.value === undefined ? 'Unavailable' : displayNumber.format(metric.value)}
            </strong>
            {'detail' in metric && metric.detail && <small>{metric.detail}</small>}
          </article>
        ))}
      </div>
      <section className="table-panel context-growth">
        <div className="table-title">
          <h2>
            <Icon name="memory" size={18} />
            Context by project
          </h2>
          <a className="link-button secondary" href={workspaceHref('memory')}>
            Browse records <Icon name="arrow" size={15} />
          </a>
        </div>
        {growth.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  {['Project', 'Active records', 'Proposed', 'Added in 7 days', 'Last added'].map(
                    (label) => (
                      <th scope="col" key={label}>
                        {label}
                      </th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {growth.map((p) => {
                  const entry = byProject.get(p.id);
                  return (
                    <tr key={p.id}>
                      <td>
                        <a href={workspaceHref('memory', p.id)}>{projectName(data, p.id)}</a>
                      </td>
                      <td>{counts ? displayNumber.format(entry?.active ?? 0) : '—'}</td>
                      <td>{counts ? displayNumber.format(entry?.proposed ?? 0) : '—'}</td>
                      <td>{counts ? displayNumber.format(entry?.added_week ?? 0) : '—'}</td>
                      <td>{entry?.last_added ? timeLabel(entry.last_added) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty secondary-empty">
            <p>No projects in the loaded snapshot.</p>
            <a href={workspaceHref('projects')}>Open project directory</a>
          </div>
        )}
      </section>
    </section>
  );
}
