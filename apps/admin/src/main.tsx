import {
  Component,
  StrictMode,
  Suspense,
  lazy,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { ActivityTable } from './ActivityTable';
import type { Snapshot } from './types';
import { Brand, Icon, type IconName } from './Icons';
import {
  destinations,
  readWorkspaceRoute,
  viewLabels,
  workspaceHref,
  type View,
} from './workspace-route';
import { formatBytes, projectName } from './labels';
import '@xyflow/react/dist/style.css';
import './style.css';
import './dashboard.css';
import './console.css';
import './components.css';
import './shell-journeys.css';
import { Notifications } from './NotificationMenu';
import type { Notice } from './notifications';
import './notifications.css';
const GraphExplorer = lazy(() => import('./Graph').then((m) => ({ default: m.GraphExplorer })));
const Views = () => import('./AdminViews');
const Overview = lazy(() => Views().then((m) => ({ default: m.OverviewView })));
const Projects = lazy(() => Views().then((m) => ({ default: m.ProjectsView })));
const Credentials = lazy(() => import('./Credentials'));
const People = lazy(() => Views().then((m) => ({ default: m.PeopleView })));
const System = lazy(() => Views().then((m) => ({ default: m.SystemView })));
const ContextRecords = lazy(() => import('./ContextRecords'));
const MemorySync = lazy(() => import('./MemorySync'));
const Insights = lazy(() => import('./Insights'));
const LiveRuns = lazy(() => import('./LiveRuns'));
const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 } },
});
const navigationGroups = [
  { label: 'Workspace', items: destinations.slice(0, 3) },
  { label: 'Operations', items: destinations.slice(3) },
];
const descriptions: Record<View, string> = {
  overview: 'Review workspace status and choose where to work next.',
  projects: 'Open a project to inspect its context, members and activity.',
  memory: 'Browse the context records available in this workspace.',
  atlas: 'Explore relationships between projects and context.',
  sync: 'Review source inventory and memory synchronization.',
  people: 'Inspect profiles, project memberships and connected clients.',
  credentials: 'Review access requests and manage teammate credentials.',
  activity: 'Review recent operations and their outcomes.',
  coverage: 'Check knowledge coverage, mapping gaps and upcoming expiry.',
  runs: 'Inspect observed agent runs and reported usage.',
  system: 'Inspect collector status and console boundaries.',
};
class ConsoleBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div className="login">
        <Brand />
        <div className="login-card">
          <h1>Unable to load this view</h1>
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
  const mainContent = useRef<HTMLElement>(null);
  const [token, setToken] = useState('');
  const [loginError, setLoginError] = useState('');
  const [busy, setBusy] = useState(false);
  const [logoutError, setLogoutError] = useState(false);
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [destination, setDestination] = useState<Notice | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [now, setNow] = useState(Date.now);
  const [{ view: tab, project }, setRoute] = useState(() => readWorkspaceRoute(location.hash));
  const pageHeading = useRef<HTMLHeadingElement>(null);
  const previousTab = useRef(tab);
  useEffect(() => {
    document.title = `${viewLabels[tab]} · Relory Console`;
    if (previousTab.current !== tab) {
      previousTab.current = tab;
      pageHeading.current?.focus();
    }
  }, [tab]);

  useEffect(() => {
    const update = () => {
      const next = readWorkspaceRoute(location.hash);
      if (next.view !== 'activity' || next.project) setIssuesOnly(false);
      setRoute(next);
    };
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);
  const navigate = (view: View, scope = project) => {
    location.hash = workspaceHref(view, scope);
    setRoute({ view, project: scope });
  };
  // The destination may be a lazy view that has not yet mounted.
  useEffect(() => {
    if (!destination || destination.view !== tab) return;
    const focus = () => {
      const target = destination.target
        ? document.getElementById(destination.target)
        : pageHeading.current;
      if (!target) return false;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: destination.target ? 'center' : 'start' });
      setDestination(null);
      return true;
    };
    if (focus() || !mainContent.current) return;
    const observer = new MutationObserver(() => {
      if (focus()) observer.disconnect();
    });
    observer.observe(mainContent.current, { childList: true, subtree: true });
    const timeout = window.setTimeout(() => {
      observer.disconnect();
      setDestination(null);
    }, 4000);
    return () => {
      observer.disconnect();
      clearTimeout(timeout);
    };
  }, [destination, tab]);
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
    setLogoutError(false);
    try {
      const response = await fetch('/admin/logout', { method: 'POST' });
      if (!response.ok && response.status !== 401) throw Error();
      cache.clear();
      await query.refetch();
    } catch {
      setLogoutError(true);
    }
  };
  if (!data && query.error && query.error.message !== 'Sign in required')
    return (
      <div className="login">
        <Brand />
        <div className="login-card">
          <h1>Console unavailable</h1>
          <p role="alert">The workspace snapshot could not be loaded.</p>
          <button disabled={query.isFetching} onClick={() => void query.refetch()}>
            <Icon name="refresh" size={16} /> Retry
          </button>
        </div>
      </div>
    );
  if (!data && query.isPending)
    return (
      <div className="login">
        <Brand />
        <div className="login-card" role="status">
          Opening Relory Console…
        </div>
      </div>
    );
  if (!data || query.error?.message === 'Sign in required')
    return (
      <div className="login">
        <Brand />
        <div className="login-card">
          <h1>Sign in to Relory</h1>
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
          {(loginError || (query.error && query.error.message !== 'Sign in required')) && (
            <p role="alert">{loginError || query.error?.message}</p>
          )}
          <small>
            Use the token in <code>.local/admin/login-token</code>.
          </small>
        </div>
      </div>
    );
  const section = destinations.find(({ views }) => views.some((view) => view === tab))!;
  const age = Math.max(0, Math.round((now - new Date(data.generated_at).getTime()) / 1000));
  const events =
    tab === 'overview'
      ? data.events
      : data.events.filter((e) => !project || e.project_id === project);
  const withProject = tab !== 'overview' && tab !== 'system';
  const projectAvailable = data.projects.some((item) => item.id === project);
  const eventSampleTruncated = data.coverage?.events_truncated;

  return (
    <div className={`shell section-${tab}`}>
      <a
        className="skip-to-content"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault();
          mainContent.current?.focus();
        }}
      >
        Skip to content
      </a>
      <aside className="sidebar">
        <div className="sidebar-brand">
          <Brand />
          <span>Operator console</span>
        </div>
        <nav aria-label="Console sections">
          {navigationGroups.map((group) => (
            <div className="sidebar-group" key={group.label}>
              <p className="sidebar-group-label">{group.label}</p>
              {group.items.map((item) => (
                <a
                  href={workspaceHref(item.id, project)}
                  className={`nav ${section.id === item.id ? 'active' : ''}`}
                  aria-current={section.id === item.id ? 'page' : undefined}
                  key={item.id}
                >
                  <Icon name={item.icon} />
                  {item.label}
                </a>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="sidebar-workspace">
            <span>Workspace</span>
            <strong>{data.organization_name || 'Current workspace'}</strong>
          </div>
          <button className="quiet" onClick={() => void logout()}>
            <Icon name="logout" size={15} />
            Sign out
          </button>
        </div>
      </aside>
      <main id="main-content" ref={mainContent} tabIndex={-1}>
        <nav className="mobile-nav journey-mobile-nav" aria-label="Mobile console sections">
          <Brand />
          <label className="mobile-section-select">
            <span className="sr-only">Console section</span>
            <select value={section.id} onChange={(e) => navigate(e.target.value as View)}>
              {destinations.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <button className="secondary" onClick={() => void logout()} aria-label="Sign out">
            <Icon name="logout" size={14} />
          </button>
        </nav>
        {logoutError && (
          <p role="alert" className="notice-warning">
            Could not sign out. Check your connection and try again.
          </p>
        )}
        <header className="page-header">
          <div>
            <h1 ref={pageHeading} tabIndex={-1}>
              {section.label}
            </h1>
            <p>{descriptions[tab]}</p>
          </div>
          <div className="header-actions">
            <Notifications
              data={data}
              stale={age > 30 || query.isError}
              paused={!autoRefresh}
              onOpen={(item) => {
                setIssuesOnly(item.view === 'activity');
                navigate(item.view, '');
                setDestination(item);
              }}
            />
            <button
              type="button"
              className="secondary header-refresh"
              onClick={() => void query.refetch()}
              disabled={query.isFetching}
              aria-label="Refresh dashboard"
              title="Refresh dashboard"
            >
              <Icon name="refresh" size={16} />
              <span>Refresh</span>
            </button>
          </div>
        </header>
        <div className="scope-toolbar">
          {withProject && (
            <label className="filter control-select">
              <span className="scope-label">
                <Icon name="filter" size={16} /> Project scope
              </span>
              <select
                aria-label="Project scope"
                value={project}
                onChange={(e) => navigate(tab, e.target.value)}
              >
                <option value="">All projects</option>
                {project && !projectAvailable && (
                  <option value={project} disabled>
                    Project unavailable
                  </option>
                )}
                {data.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {projectName(data, p.id)}
                  </option>
                ))}
              </select>
              <Icon name="chevronDown" size={16} />
            </label>
          )}
          <div className={`freshness ${age > 30 || query.isError ? 'stale' : ''}`}>
            <Icon name={age > 30 || query.isError ? 'warning' : 'clock'} size={15} />
            <span>
              {query.isError
                ? 'Refresh failed. Showing the last snapshot.'
                : !autoRefresh
                  ? `Updates paused · ${age}s old`
                  : age > 30
                    ? 'Snapshot stale · refresh to retry'
                    : `Snapshot · ${age}s ago`}
            </span>
            <button
              className="refresh-cadence cadence-button"
              onClick={() => setAutoRefresh(!autoRefresh)}
            >
              <Icon name={autoRefresh ? 'pause' : 'play'} size={15} />
              {autoRefresh ? 'Pause updates' : 'Resume updates'}
            </button>
          </div>
          <span className="sr-only" role="status">
            {query.isError
              ? 'Snapshot refresh failed.'
              : age > 30 && autoRefresh
                ? 'Snapshot is stale.'
                : ''}
          </span>
        </div>
        {section.views.length > 1 && (
          <nav className="view-nav" aria-label={section.label + ' views'}>
            {section.views.map((view) => (
              <a
                key={view}
                href={workspaceHref(view, project)}
                aria-current={view === tab ? 'page' : undefined}
              >
                {viewLabels[view]}
              </a>
            ))}
          </nav>
        )}
        {tab === 'activity' && (
          <>
            {!project && (
              <>
                <h2 className="metrics-heading">
                  Organization activity <small>Last {data.window_hours} hours</small>
                </h2>
                <div className="metrics">
                  {[
                    ['Operations', data.totals.requests, 'activity'],
                    ['Published payload', formatBytes(data.totals.published_bytes), 'upload'],
                    ['Retrieved payload', formatBytes(data.totals.retrieved_bytes), 'download'],
                    ['Denied & errors', data.totals.failures, 'shield'],
                  ].map(([label, value, icon]) => (
                    <article className="metric" key={label}>
                      <span className="metric-heading">
                        {label}
                        <span className="metric-icon">
                          <Icon name={icon as IconName} size={17} />
                        </span>
                      </span>
                      <strong>{value}</strong>
                    </article>
                  ))}
                </div>
              </>
            )}
            {eventSampleTruncated && (
              <p className="bounded-notice">
                <Icon name="clock" size={16} />
                The event feed shows the latest {data.events.length} organization events.
              </p>
            )}
          </>
        )}
        {tab === 'activity' && (
          <ActivityTable
            key={project + String(issuesOnly)}
            data={data}
            project={project}
            events={events}
            limit={200}
            initialOutcome={issuesOnly ? 'issues' : ''}
          />
        )}
        <Suspense
          fallback={<div className="loading-panel">Opening {viewLabels[tab].toLowerCase()}…</div>}
        >
          {tab === 'atlas' ? (
            <GraphExplorer key={project} data={data} project={project} />
          ) : tab === 'credentials' ? (
            <Credentials
              key={project}
              data={data}
              project={project}
              onChanged={() => void query.refetch()}
            />
          ) : tab === 'memory' ? (
            <ContextRecords key={project} data={data} project={project} />
          ) : tab === 'sync' ? (
            <MemorySync key={project} data={data} project={project} />
          ) : tab === 'projects' ? (
            <Projects
              key={project}
              data={data}
              project={project}
              onChanged={() => void query.refetch()}
            />
          ) : tab === 'people' ? (
            <People data={data} project={project} />
          ) : tab === 'runs' ? (
            <LiveRuns key={project} data={data} project={project} />
          ) : tab === 'system' ? (
            <System data={data} />
          ) : tab === 'overview' ? (
            <Overview data={data} />
          ) : tab === 'coverage' ? (
            <Insights data={data} project={project} />
          ) : null}
        </Suspense>
        {tab === 'overview' && (
          <ActivityTable
            data={data}
            project=""
            events={events}
            limit={6}
            onExpand={() => navigate('activity', '')}
          />
        )}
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
