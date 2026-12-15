import { useMemo, useState } from 'react';
import type { Activity, Snapshot } from './types';
import { Icon } from './Icons';
import { formatBytes, projectName, userName, clientName, timeLabel } from './labels';
import { workspaceHref } from './workspace-route';
import './journeys.css';

const operationNames: Record<string, string> = {
  'context_hook.prompt': 'Task context prepared',
  'context_hook.before_edit': 'Before-edit context check',
  'context_hook.stop': 'Completion checkpoint',
  complete_task: 'Task completed',
  get_context: 'Context retrieved',
  read_context: 'Memory read',
  search_context: 'Context search',
  propose_context: 'Memory proposed',
  explore_context: 'Authorized project exploration',
  'mcp.initialize': 'MCP session initialized',
  'mcp.tools.list': 'Tool catalog requested',
  'mcp.notifications.initialized': 'MCP client ready',
  start_task: 'Task started',
  get_changes: 'Changes checked',
  manage_work: 'Work coordination',
  pre_edit_check: 'Edit overlap checked',
};
const operationLabel = (operation: string) =>
  operationNames[operation] ?? operation.replaceAll(/[_.]/g, ' ');
const pageSize = 25;

export function ActivityTable({
  events,
  data,
  limit = 200,
  onExpand,
  project = '',
}: {
  events: Activity[];
  data: Snapshot;
  limit?: number;
  onExpand?: () => void;
  project?: string;
}) {
  const [search, setSearch] = useState('');
  const [outcome, setOutcome] = useState('');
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
      (!outcome || e.outcome === outcome) &&
      (!term ||
        [
          operationLabel(e.operation),
          e.operation,
          userName(data, e.subject_id),
          projectName(data, e.project_id),
          clientName(e.client_family),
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
    setPage(0);
  };

  return (
    <section className="table-panel journey-panel activity-log">
      <div className="table-title">
        <h2>
          <Icon name="activity" size={17} /> Activity log
        </h2>
        <span className="count-chip">
          {onExpand
            ? rows.length + ' shown'
            : filtered.length + (filtered.length === 1 ? ' event' : ' events')}
        </span>
      </div>
      {!onExpand && (
        <>
          <p className="journey-note">
            {project ? projectName(data, project) : 'All projects'} · Filters cover the loaded
            activity sample.
            {data.coverage?.events_truncated && ' Older events may be outside this sample.'}
          </p>
          <div className="journey-toolbar">
            <label className="directory-search">
              <Icon name="search" size={16} />
              <input
                type="search"
                aria-label="Search activity"
                placeholder="Search operation, person or project"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(0);
                }}
              />
            </label>
            <select
              aria-label="Activity outcome"
              value={outcome}
              onChange={(e) => {
                setOutcome(e.target.value);
                setPage(0);
              }}
            >
              <option value="">All outcomes</option>
              <option value="ok">Successful</option>
              <option value="denied">Denied</option>
              <option value="error">Error</option>
            </select>
            {(search || outcome) && (
              <button className="secondary" onClick={reset}>
                Clear filters
              </button>
            )}
          </div>
        </>
      )}
      {rows.length > 0 && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                {['Time', 'Operation', 'Who / where', 'In / out', 'Duration', 'Outcome'].map(
                  (x) => (
                    <th scope="col" key={x}>
                      {x}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => {
                const session = data.sessions.find((s) => s.id === e.session_id);
                return (
                  <tr key={e.id}>
                    <td>{timeLabel(e.created_at)}</td>
                    <td>
                      <b>{operationLabel(e.operation)}</b>
                      <small>{e.transport.toUpperCase()}</small>
                      {e.records.length > 0 && (
                        <details className="references">
                          <summary>
                            <Icon name="chevron" size={14} />
                            {e.records.length} context reference{e.records.length === 1 ? '' : 's'}
                          </summary>
                          {e.records.map((r, i) => (
                            <div key={r.id + ':' + i}>
                              <b>
                                {data.records.find((m) => m.id === r.id)?.title ?? 'Context record'}
                              </b>{' '}
                              · v{r.version}
                              <small>
                                {projectName(data, r.provider_project_id)}
                                {r.provider_project_id !== e.project_id ? ' · cross-project' : ''}
                              </small>
                              <small className="technical-id">{r.id}</small>
                              <a href={workspaceHref('memory', r.provider_project_id)}>
                                View project records
                              </a>
                            </div>
                          ))}
                        </details>
                      )}
                    </td>
                    <td>
                      <b>{userName(data, e.subject_id)}</b>
                      <small>
                        {clientName(
                          e.client_family === 'unknown'
                            ? (session?.client_family ?? null)
                            : e.client_family,
                        )}{' '}
                        · {projectName(data, e.project_id)}
                      </small>
                    </td>
                    <td>
                      {formatBytes(e.input_bytes)} / {formatBytes(e.output_bytes)}
                    </td>
                    <td>
                      <span className="duration">
                        {e.duration_ms}
                        <small>ms</small>
                      </span>
                    </td>
                    <td>
                      <span className={'pill ' + e.outcome}>
                        <Icon name={e.outcome === 'ok' ? 'check' : 'warning'} size={14} />
                        {e.outcome === 'ok'
                          ? 'Successful'
                          : e.outcome === 'denied'
                            ? 'Denied'
                            : 'Error'}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!rows.length && (
        <div className="empty">
          <Icon name="activity" size={24} />
          {scoped.length
            ? 'No events match these filters.'
            : 'No activity in the loaded sample for this scope.'}
          {scoped.length > 0 && (
            <button className="secondary" onClick={reset}>
              Clear filters
            </button>
          )}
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
            disabled={currentPage === 0}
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
