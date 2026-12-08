import type { Activity, Snapshot } from './types';
import { Icon } from './Icons';
import { projectName, userName, clientName } from './labels';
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
export function ActivityTable({
  events,
  data,
  limit = 200,
  onExpand,
}: {
  events: Activity[];
  data: Snapshot;
  limit?: number;
  onExpand?: () => void;
}) {
  const bytes = (n: number) =>
    new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n) + ' B';
  return (
    <section className="table-panel">
      <div className="table-title">
        <h2>
          <Icon name="activity" size={17} />
          Activity log<span className="count-chip">{events.length}</span>
        </h2>
        {onExpand && (
          <button className="text-button" onClick={onExpand}>
            All events
            <Icon name="arrow" size={14} />
          </button>
        )}
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {['Time', 'Operation', 'Who / where', 'In / out', 'Duration', 'Outcome'].map((x) => (
                <th key={x}>{x}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {events.slice(0, limit).map((e) => {
              const session = data.sessions.find((s) => s.id === e.session_id);
              return (
                <tr key={e.id}>
                  <td>{new Date(e.created_at).toLocaleTimeString()}</td>
                  <td>
                    <b>
                      {operationNames[e.operation] ??
                        e.operation.replaceAll('_', ' ').replaceAll('.', ' · ')}
                    </b>
                    <small>
                      {e.operation} · {e.transport.toUpperCase()}
                    </small>
                    {e.records.length > 0 && (
                      <details className="references">
                        <summary>
                          {e.records.length} context reference{e.records.length === 1 ? '' : 's'}
                        </summary>
                        {e.records.map((r, i) => (
                          <div key={`${r.id}:${i}`}>
                            <b>
                              {data.records.find((m) => m.id === r.id)?.title ?? 'Context record'}
                            </b>{' '}
                            · v{r.version}
                            <small>
                              {projectName(data, r.provider_project_id)}
                              {r.provider_project_id !== e.project_id ? ' · cross-project' : ''}
                            </small>
                            <small className="technical-id">{r.id}</small>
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
                    {bytes(e.input_bytes)} / {bytes(e.output_bytes)}
                  </td>
                  <td>
                    <span className="duration">
                      {e.duration_ms}
                      <small>ms</small>
                    </span>
                  </td>
                  <td>
                    <span className={'pill ' + e.outcome}>
                      <Icon name={e.outcome === 'ok' ? 'check' : 'warning'} size={11} />
                      {e.outcome}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!events.length && (
        <div className="empty">
          <Icon name="activity" size={24} />
          No activity observed in this project scope.
        </div>
      )}
    </section>
  );
}
