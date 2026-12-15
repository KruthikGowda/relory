import { useMemo, useState } from 'react';
import type { Activity, Snapshot } from './types';
import { Icon } from './Icons';
import { formatBytes, projectName, userName, clientName } from './labels';
import { workspaceHref } from './workspace-route';
import './journeys.css';
import './activity-log.css';

const names: Record<string, string> = {
  'context_hook.prompt': 'Task context',
  'context_hook.before_edit': 'Before-edit check',
  'context_hook.stop': 'Completion checkpoint',
  'context_hook.stop.review_pending': 'Memory review unconfirmed',
  'context_hook.stop.review_required': 'Memory review required',
  'context_hook.stop.reviewed': 'Memory review receipt',
  complete_task: 'Task completion',
  get_context: 'Context retrieval',
  read_context: 'Memory read',
  search_context: 'Context search',
  propose_context: 'Memory proposal',
  review_context: 'Memory review',
  review_queue: 'Review queue',
  feedback_context: 'Memory feedback',
  explore_context: 'Project exploration',
  'mcp.initialize': 'MCP session setup',
  'mcp.tools.list': 'Tool catalog',
  'mcp.notifications.initialized': 'MCP client ready',
  'mcp.ensure_workspace': 'Project registration',
  'mcp.send_to_teammate': 'Teammate delivery',
  start_task: 'Task start',
  get_changes: 'Change check',
  manage_work: 'Work coordination',
  pre_edit_check: 'Edit overlap check',
};
const label = (operation: string) =>
  Object.hasOwn(names, operation) ? names[operation]! : operation.replaceAll(/[_.]/g, ' ');
const category = (operation: string) => {
  if (/review|feedback/.test(operation)) return 'reviews';
  if (/handoff|send_to_teammate/.test(operation)) return 'handoffs';
  if (/context|changes/.test(operation)) return 'memory';
  return 'other';
};
const outcomeLabel = (outcome: string) =>
  outcome === 'ok'
    ? 'Successful'
    : outcome === 'denied'
      ? 'Denied'
      : outcome === 'error'
        ? 'Error'
        : outcome.replaceAll('_', ' ');
const clock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
const day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const exact = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'short',
});
const pageSize = 25;

function displayClient(e: Activity, data: Snapshot) {
  return clientName(
    !e.client_family || e.client_family === 'unknown'
      ? (data.sessions.find((s) => s.id === e.session_id)?.client_family ?? null)
      : e.client_family,
  );
}

function EventDetails({ event: e, data }: { event: Activity; data: Snapshot }) {
  const timestamp = Date.parse(e.created_at);
  const when = Number.isFinite(timestamp) ? exact.format(timestamp) : 'Time unavailable';
  return (
    <details className="event-row">
      <summary className="event-grid">
        <span className="event-operation">
          <Icon name="chevron" size={16} />
          <span>
            <b>{label(e.operation)}</b>
            <small>
              {e.transport.toUpperCase()} · {displayClient(e, data)}
            </small>
          </span>
        </span>
        <span className="event-owner">
          <b>{userName(data, e.subject_id)}</b>
          <small>{projectName(data, e.project_id)}</small>
        </span>
        <time title={when} dateTime={e.created_at} className="event-time">
          {Number.isFinite(timestamp) ? (
            <>
              {clock.format(timestamp)}
              <small>{day.format(timestamp)}</small>
            </>
          ) : (
            when
          )}
        </time>
        <span className="event-duration">{e.duration_ms.toLocaleString()} ms</span>
        <span className={'event-status ' + e.outcome}>
          <Icon name={e.outcome === 'ok' ? 'check' : 'warning'} size={14} />
          {outcomeLabel(e.outcome)}
        </span>
      </summary>
      <div className="event-detail">
        <dl>
          <div>
            <dt>Recorded</dt>
            <dd>{when}</dd>
          </div>
          <div>
            <dt>Operation</dt>
            <dd>
              <code>{e.operation}</code>
            </dd>
          </div>
          <div>
            <dt>Duration</dt>
            <dd>{e.duration_ms.toLocaleString()} ms</dd>
          </div>
          <div>
            <dt>Input / output</dt>
            <dd>
              {formatBytes(e.input_bytes)} / {formatBytes(e.output_bytes)}
            </dd>
          </div>
          <div className="event-id">
            <dt>Event ID</dt>
            <dd>
              <code>{e.id}</code>
            </dd>
          </div>
        </dl>
        {e.records.length > 0 ? (
          <div className="event-references">
            <strong>
              {e.records.length} context reference{e.records.length === 1 ? '' : 's'}
            </strong>
            {e.records.map((ref, i) => {
              const source = data.projects.find((p) => p.id === ref.provider_project_id);
              const record = data.records.find(
                (r) => r.id === ref.id && r.project_id === ref.provider_project_id,
              );
              return (
                <div className="event-reference" key={ref.id + ':' + i}>
                  <div>
                    <b>
                      {record?.title || 'Context record'} · v{ref.version}
                    </b>
                    <small>
                      {source?.name ?? 'Project outside this snapshot'}
                      {ref.provider_project_id !== e.project_id ? ' · cross-project' : ''}
                    </small>
                    <code>{ref.id}</code>
                  </div>
                  {source && (
                    <a href={workspaceHref('memory', source.id)}>
                      View project records <Icon name="arrow" size={14} />
                    </a>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <p>No context references recorded.</p>
        )}
      </div>
    </details>
  );
}

export function ActivityTable({
  events,
  data,
  limit = 200,
  onExpand,
  project = '',
  initialOutcome = '',
}: {
  events: Activity[];
  data: Snapshot;
  limit?: number;
  onExpand?: () => void;
  project?: string;
  initialOutcome?: '' | 'issues';
}) {
  const [search, setSearch] = useState('');
  const [outcome, setOutcome] = useState<string>(initialOutcome);
  const [kind, setKind] = useState('');
  const [page, setPage] = useState(0);
  const scoped = useMemo(
    () =>
      events
        .filter((e) => !project || e.project_id === project)
        .toSorted((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    [events, project],
  );
  const term = search.trim().toLowerCase();
  const filtered = scoped.filter(
    (e) =>
      (!outcome ||
        (outcome === 'issues'
          ? e.outcome === 'denied' || e.outcome === 'error'
          : e.outcome === outcome)) &&
      (!kind || category(e.operation) === kind) &&
      (!term ||
        [
          label(e.operation),
          e.id,
          e.operation,
          e.transport,
          userName(data, e.subject_id),
          projectName(data, e.project_id),
          displayClient(e, data),
          ...e.records.map((r) => r.id),
        ]
          .join(' ')
          .toLowerCase()
          .includes(term)),
  );
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pages - 1);
  const rows = onExpand
    ? scoped.slice(0, limit)
    : filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const reset = () => {
    setSearch('');
    setOutcome('');
    setKind('');
    setPage(0);
  };
  const active = Boolean(search || outcome || kind);
  return (
    <section className="table-panel journey-panel activity-log" aria-label="Activity log">
      <div className="table-title">
        <h2>
          <Icon name="activity" size={17} />
          Activity log
        </h2>
        <span className="count-chip" aria-live="polite">
          {onExpand
            ? rows.length + ' shown'
            : filtered.length + (filtered.length === 1 ? ' event' : ' events')}
        </span>
      </div>
      {!onExpand && (
        <>
          <p className="journey-note">
            {project ? projectName(data, project) : 'All projects'} · Loaded agent events ·{' '}
            {clock.resolvedOptions().timeZone}
            {data.coverage?.events_truncated && '. Older events may be outside this sample.'}
          </p>
          <div className="journey-toolbar">
            <label className="directory-search">
              <Icon name="search" size={16} />
              <input
                type="search"
                aria-label="Search activity"
                placeholder="Search event, person, client or ID"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(0);
                }}
              />
            </label>
            <select
              aria-label="Activity category"
              value={kind}
              onChange={(e) => {
                setKind(e.target.value);
                setPage(0);
              }}
            >
              <option value="">All categories</option>
              <option value="reviews">Reviews &amp; feedback</option>
              <option value="handoffs">Handoffs</option>
              <option value="memory">Memory &amp; context</option>
              <option value="other">Other operations</option>
            </select>
            <select
              aria-label="Activity outcome"
              value={outcome}
              onChange={(e) => {
                setOutcome(e.target.value);
                setPage(0);
              }}
            >
              <option value="">All outcomes</option>
              <option value="issues">Denied &amp; errors</option>
              <option value="ok">Successful</option>
              <option value="denied">Denied</option>
              <option value="error">Error</option>
            </select>
            {active && (
              <button className="secondary" onClick={reset}>
                Clear filters
              </button>
            )}
          </div>
        </>
      )}
      {rows.length > 0 ? (
        <>
          <div className="event-head event-grid" aria-hidden="true">
            <span>Operation / client</span>
            <span>Person / project</span>
            <span>Time</span>
            <span>Duration</span>
            <span>Outcome</span>
          </div>
          {rows.map((e) => (
            <EventDetails key={e.id} event={e} data={data} />
          ))}
        </>
      ) : (
        <div className="empty" role="status">
          <Icon name="activity" size={24} />
          {scoped.length
            ? 'No matching events in the loaded sample.'
            : 'No activity in the loaded sample for this scope.'}
        </div>
      )}
      {!onExpand && pages > 1 && (
        <div className="journey-pagination">
          <span aria-live="polite">
            {currentPage * pageSize + 1}–{Math.min((currentPage + 1) * pageSize, filtered.length)}{' '}
            of {filtered.length}
          </span>
          <button
            className="secondary"
            disabled={!currentPage}
            onClick={() => setPage(currentPage - 1)}
          >
            Previous
          </button>
          <button
            className="secondary"
            disabled={currentPage === pages - 1}
            onClick={() => setPage(currentPage + 1)}
          >
            Next
          </button>
        </div>
      )}
      {onExpand && (
        <div className="journey-pagination">
          <button className="text-button" onClick={onExpand}>
            View all events <Icon name="arrow" size={14} />
          </button>
        </div>
      )}
    </section>
  );
}
