import { Component, StrictMode, Suspense, lazy, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { ActivityTable } from './ActivityTable';
import type { Snapshot } from './types';
import { Brand, Icon, type IconName } from './Icons';
import { projectName } from './labels';
import '@xyflow/react/dist/style.css';
import './style.css';
import './dashboard.css';
import './console.css';
const GraphExplorer = lazy(() => import('./Graph').then((m) => ({ default: m.GraphExplorer })));
const Views = () => import('./AdminViews');
const Overview = lazy(() => Views().then((m) => ({ default: m.OverviewView })));
const Projects = lazy(() => Views().then((m) => ({ default: m.ProjectsView })));
const Credentials = lazy(() => import('./Credentials'));
const People = lazy(() => Views().then((m) => ({ default: m.PeopleView })));
const System = lazy(() => Views().then((m) => ({ default: m.SystemView })));
const Memory = lazy(() => Views().then((m) => ({ default: m.MemoryView })));
const Insights = lazy(() => import('./Insights'));
const LiveRuns = lazy(() => import('./LiveRuns'));
const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 } },
});
const navigation = [
  {
    id: 'overview',
    label: 'Overview',
    icon: 'dashboard',
    group: 'WORKSPACE',
    title: 'Your team, in context.',
    description: 'The knowledge, people and activity across your workspace.',
  },
  {
    id: 'atlas',
    label: 'Context atlas',
    icon: 'orbit',
    group: 'WORKSPACE',
    title: 'A new dimension of context.',
    description: 'Follow projects, knowledge and agent activity through a shared space.',
  },
  {
    id: 'memory',
    label: 'Memory',
    icon: 'memory',
    group: 'WORKSPACE',
    title: 'Project memory',
    description: 'Check active records, proposed observations and when memory was last added.',
  },
  {
    id: 'projects',
    label: 'Projects',
    icon: 'project',
    group: 'WORKSPACE',
    title: 'Every project. In perspective.',
    description: 'Explore context, memberships and sharing policies by project.',
  },
  {
    id: 'people',
    label: 'People & agents',
    icon: 'users',
    group: 'ACCESS',
    title: 'People & agents',
    description: 'See who has project access and which harnesses have connected.',
  },
  {
    id: 'credentials',
    label: 'Credentials',
    icon: 'shield',
    group: 'ACCESS',
    title: 'Credentials',
    description: 'Issue named credentials, choose project access and connect a harness.',
  },
  {
    id: 'activity',
    label: 'Activity',
    icon: 'activity',
    group: 'OBSERVABILITY',
    title: 'Follow the work.',
    description: 'Authenticated context operations, payloads and outcomes.',
  },
  {
    id: 'runs',
    label: 'Live runs',
    icon: 'agent',
    group: 'OBSERVABILITY',
    title: 'See the agents work together.',
    description:
      'Real tasks, local harness token counters, context latency and advisory file ownership.',
  },
  {
    id: 'system',
    label: 'System',
    icon: 'system',
    group: 'OBSERVABILITY',
    title: 'A clear operational picture.',
    description: 'Snapshot freshness, administration boundaries and telemetry coverage.',
  },
] as const;
type Section = (typeof navigation)[number]['id'];
const currentSection = (): Section => {
  const hash = location.hash.slice(1);
  return navigation.find((n) => n.id === hash)?.id ?? 'atlas';
};
class ConsoleBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div className="login">
        <Brand compact />
        <div className="login-card">
          <span className="eyebrow">RELORY CONSOLE</span>
          <h1>Refresh your workspace.</h1>
          <p>
            The console could not load this view. This can happen when a new local build replaces an
            open version.
          </p>
          <button onClick={() => location.reload()}>
            <Icon name="refresh" size={16} />
            Reload console
          </button>
        </div>
      </div>
    ) : (
      this.props.children
    );
  }
}
function App() {
  const cache = useQueryClient();
  const [token, setToken] = useState('');
  const [loginError, setLoginError] = useState('');
  const [busy, setBusy] = useState(false);
  const [project, setProject] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [now, setNow] = useState(Date.now);
  const [tab, setTab] = useState<Section>(currentSection);
  useEffect(() => {
    const update = () => setTab(currentSection());
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);
  const navigate = (id: Section) => {
    location.hash = id;
    setTab(id);
  };
  const query = useQuery<Snapshot>({
    queryKey: ['snapshot'],
    queryFn: async ({ signal }) => {
      const r = await fetch('/admin/snapshot', { signal, cache: 'no-store' });
      if (!r.ok)
        throw new Error(
          r.status === 401 ? 'Sign in required' : 'Snapshot unavailable. Check the collector.',
        );
      return r.json();
    },
    refetchInterval: autoRefresh ? 15000 : false,
  });
  const data = query.data;
  useEffect(() => {
    if (!data) return;
    const clock = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(clock);
  }, [Boolean(data)]);
  const login = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setLoginError('');
    try {
      const r = await fetch('/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: token.trim() }),
      });
      setToken('');
      if (!r.ok)
        throw new Error(
          r.status === 429
            ? 'Too many sign-in attempts. Wait a minute, then retry.'
            : 'Use the dashboard operator token. Teammate MCP tokens cannot sign in.',
        );
      await query.refetch();
    } catch (error) {
      setLoginError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const logout = async () => {
    await fetch('/admin/logout', { method: 'POST' });
    cache.clear();
    await query.refetch();
  };
  if (!data || query.error?.message === 'Sign in required')
    return (
      <div className="login">
        <Brand compact />
        <div className="login-card">
          <span className="eyebrow icon-label">
            <Icon name="shield" size={14} />
            RELORY CONSOLE
          </span>
          <h1>
            The right context.
            <br />
            For every agent.
          </h1>
          <p>Sign in to explore your projects, people and shared knowledge.</p>
          <form onSubmit={login}>
            <label htmlFor="token">Operator access token</label>
            <input
              id="token"
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              autoComplete="off"
              required
            />
            <button disabled={busy}>
              {busy ? 'Connecting…' : 'Open Relory Console'}
              <Icon name="arrow" />
            </button>
          </form>
          <p role="status">{loginError || query.error?.message || 'Loading…'}</p>
          <small>
            Use the private .local/admin/login-token file.
            <br />
            Agent credentials cannot open this workspace.
          </small>
        </div>
      </div>
    );
  const section = navigation.find((n) => n.id === tab)!;
  const age = Math.max(0, Math.round((now - new Date(data.generated_at).getTime()) / 1000));
  const events = data.events.filter((e) => !project || e.project_id === project);
  const explore = (id: string) => {
    setProject(id);
    navigate('atlas');
  };
  const activity = (id: string) => {
    setProject(id);
    navigate('activity');
  };
  const bytes = (value: string) =>
    new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(
      Number(value),
    ) + ' B';
  return (
    <div className={`shell section-${tab}`}>
      <aside className="sidebar">
        <Brand />
        <div className="workspace-badge">
          <span className="workspace-avatar">R</span>
          <div title={data.organization_name}>
            {data.organization_name ?? 'Local workspace'}
            <small>Operator workspace</small>
          </div>
        </div>
        <nav aria-label="Console sections">
          {(['WORKSPACE', 'ACCESS', 'OBSERVABILITY'] as const).map((group) => (
            <div key={group}>
              <p className="nav-label">{group}</p>
              {navigation
                .filter((n) => n.group === group)
                .map((n) => (
                  <a
                    href={`#${n.id}`}
                    className={`nav ${tab === n.id ? 'active' : ''}`}
                    aria-current={tab === n.id ? 'page' : undefined}
                    key={n.id}
                  >
                    <Icon name={n.icon} />
                    {n.label}
                    {tab === n.id && <span className="nav-marker" />}
                  </a>
                ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <span className="operator-chip">
            <Icon name="shield" size={13} />
            Local operator
          </span>
          <p>
            Private operator workspace
            <br />
            Names visible to administrators
          </p>
          <button className="quiet" onClick={() => void logout()}>
            <Icon name="logout" size={15} />
            Sign out
          </button>
        </div>
      </aside>
      <main>
        <nav className="mobile-nav" aria-label="Mobile console sections">
          <Brand compact />
          {navigation.map((n) => (
            <a key={n.id} href={`#${n.id}`} aria-current={tab === n.id ? 'page' : undefined}>
              <Icon name={n.icon} size={15} />
              {n.label}
            </a>
          ))}
          <button onClick={() => void logout()} aria-label="Sign out">
            <Icon name="logout" size={14} />
          </button>
        </nav>
        <div className="workspace-topbar">
          <span>
            <Icon name="project" size={13} />
            {data.organization_name ?? 'Local workspace'}
            <b>/</b>
            {section.label}
          </span>
          <span className="pilot-badge">LOCAL PILOT</span>
        </div>
        <header className="page-header">
          <div>
            <span className="eyebrow">
              {section.group} / {section.label.toUpperCase()}
            </span>
            <h1>{section.title}</h1>
            <p>{section.description}</p>
          </div>
          <button
            className="secondary"
            onClick={() => void query.refetch()}
            disabled={query.isFetching}
          >
            <Icon name="refresh" size={14} />
            Refresh
          </button>
        </header>
        <div className="scope-toolbar">
          <label className="filter">
            <Icon name="filter" size={15} />
            <select
              aria-label="Project scope"
              value={tab === 'system' ? '' : project}
              disabled={tab === 'system'}
              onChange={(e) => setProject(e.target.value)}
            >
              <option value="">All projects</option>
              {data.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {projectName(data, p.id)}
                </option>
              ))}
            </select>
          </label>
          <div className={`freshness ${age > 30 || query.isError ? 'stale' : ''}`}>
            <span className="status-dot" aria-hidden="true" />
            <span role="status">
              {query.isError
                ? query.error.message
                : age > 30
                  ? 'Snapshot stale'
                  : `Snapshot · ${age}s ago`}
            </span>
            <button
              className="refresh-cadence cadence-button"
              onClick={() => setAutoRefresh(!autoRefresh)}
              aria-pressed={!autoRefresh}
            >
              {autoRefresh ? 'Pause updates' : 'Resume updates'}
            </button>
          </div>
        </div>
        {data.truncated && (
          <div className="bounded-notice">
            <Icon name="filter" size={13} />
            <span>
              Bounded snapshot · some records or events are omitted. Organization totals still cover{' '}
              {data.window_hours} hours.
            </span>
          </div>
        )}
        {tab === 'overview' && (
          <>
            <div className="metrics-heading">
              <span>Organization activity · {data.window_hours}h</span>
              <small>All projects</small>
            </div>
            <div className="metrics">
              {[
                [
                  'Operations',
                  data.totals.requests,
                  'Authenticated project operations',
                  'activity',
                ],
                [
                  'Published',
                  bytes(data.totals.published_bytes),
                  'Input on successful writes with record receipts',
                  'upload',
                ],
                [
                  'Retrieved',
                  bytes(data.totals.retrieved_bytes),
                  'Output on successful retrieval operations',
                  'download',
                ],
                [
                  'Denied & errors',
                  data.totals.failures,
                  'Within authenticated dispatch',
                  'shield',
                ],
              ].map(([label, value, caption, icon]) => (
                <article className="metric" key={label}>
                  <span className="metric-heading">
                    {label}
                    <span className="metric-icon">
                      <Icon name={icon as IconName} size={17} />
                    </span>
                  </span>
                  <strong>{value}</strong>
                  <small>{caption}</small>
                </article>
              ))}
            </div>
          </>
        )}
        <Suspense
          fallback={<div className="loading-panel">Opening {section.label.toLowerCase()}…</div>}
        >
          {tab === 'atlas' ? (
            <GraphExplorer key={project} data={data} project={project} />
          ) : tab === 'credentials' ? (
            <Credentials data={data} project={project} onChanged={() => void query.refetch()} />
          ) : tab === 'memory' ? (
            <Memory data={data} project={project} />
          ) : tab === 'projects' ? (
            <Projects data={data} project={project} onExplore={explore} onActivity={activity} />
          ) : tab === 'people' ? (
            <People data={data} project={project} />
          ) : tab === 'runs' ? (
            <LiveRuns data={data} project={project} />
          ) : tab === 'system' ? (
            <System data={data} />
          ) : tab === 'overview' ? (
            <Overview data={data} project={project} onExplore={explore} onActivity={activity} />
          ) : (
            <Insights data={data} project={project} />
          )}
        </Suspense>
        {(tab === 'overview' || tab === 'activity') && (
          <ActivityTable
            data={data}
            events={events}
            limit={tab === 'overview' ? 6 : 200}
            onExpand={tab === 'overview' ? () => navigate('activity') : undefined}
          />
        )}
        <footer>
          <span>Relory Console · {data.organization_name ?? 'Local workspace'}</span>
          <span>Payload bytes ≠ model tokens · snapshots ≠ live connections</span>
        </footer>
      </main>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConsoleBoundary>
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>
    </ConsoleBoundary>
  </StrictMode>,
);
