import type { Snapshot } from './types';
import { projectName, userName } from './labels';
import { ActivityTable } from './ActivityTable';
import { Icon } from './Icons';
import { workspaceHref } from './workspace-route';
import { runWindowModel } from './run-model';
const number = (n: number) => new Intl.NumberFormat('en').format(n);
export default function LiveRuns({ data, project }: { data: Snapshot; project: string }) {
  const { runs, events, leases, transfers } = runWindowModel(data, project);
  const times = events
    .filter((e) => e.transport === 'mcp' && e.outcome === 'ok')
    .map((e) => e.duration_ms)
    .sort((a, b) => a - b);
  const percentile = (p: number) =>
    times.length ? `${times[Math.ceil(times.length * p) - 1]} ms` : '—';
  const input = runs.reduce((n, r) => n + (r.usage?.input_tokens ?? 0), 0),
    output = runs.reduce((n, r) => n + (r.usage?.output_tokens ?? 0), 0);
  const measured = runs.filter((r) => r.usage !== null).length;
  return (
    <div className="live-runs">
      <div className="metrics">
        {[
          [
            'Reported input tokens',
            measured ? number(input) : 'Unavailable',
            `${measured}/${runs.length} runs have counters · includes cache`,
            'download',
          ],
          ['Reported output tokens', measured ? number(output) : 'Unavailable', '', 'upload'],
          [
            'MCP processing p50 / p95',
            `${percentile(0.5)} / ${percentile(0.95)}`,
            `${times.length} successful MCP operations in registered run windows`,
            'activity',
          ],
          [
            'Memory review activity',
            `${events.filter((e) => e.operation === 'context_hook.prompt').length} starts · ${events.filter((e) => ['complete_task', 'context_hook.stop.reviewed'].includes(e.operation) && e.outcome === 'ok').length} review receipts`,
            `${events.filter((e) => e.operation === 'context_hook.stop.review_pending').length} pending reviews`,
            'agent',
          ],
        ].map(([label, value, caption, icon]) => (
          <article className="metric" key={label}>
            <span className="metric-heading">
              {label}
              <Icon name={icon as 'download' | 'upload' | 'activity' | 'agent'} size={17} />
            </span>
            <strong>{value}</strong>
            {caption && <small>{caption}</small>}
          </article>
        ))}
      </div>
      {!events.length && (
        <p className="run-note">
          No activity in these run windows.{' '}
          <a href={workspaceHref('activity', project)}>View all project activity</a>.
        </p>
      )}
      <section className="table-panel">
        <div className="table-title">
          <h2>Context passed between agents</h2>
          <span className="count-chip">{transfers.length} observed connections</span>
        </div>
        <div className="ownership-grid">
          {transfers.map((t) => {
            const label = (id: string) =>
              runs.find((r) => r.credential_id === id)?.harness === 'claude_desktop_code'
                ? 'Claude Desktop Code'
                : 'Codex CLI';
            return (
              <article key={t.id}>
                <span className="eyebrow">
                  {projectName(data, t.project_id)} · v{t.version}
                </span>
                <b>
                  <span className="flow-label">
                    {label(t.from)} <Icon name="arrow" size={15} /> {label(t.to)}
                  </span>
                </b>
                <span>
                  {data.records.find((r) => r.id === t.record_id)?.title ?? 'Context record'}
                </span>
                <small>{t.deliveries} deliveries in the loaded activity sample</small>
              </article>
            );
          })}
        </div>
        {!transfers.length && (
          <div className="empty">
            Cross-agent record references appear after a publication and another agent's retrieval.
          </div>
        )}
      </section>
      <section className="table-panel">
        <div className="table-title">
          <h2>Agent runs</h2>
          <span className="count-chip">{runs.length} registered runs</span>
        </div>
        <p className="run-note">
          Token counts come from the harness. MCP latency covers server processing.
        </p>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                {[
                  'Task / project',
                  'Agent / owner',
                  'State',
                  'Input / output',
                  'Cache read / write',
                  'Accounting units',
                ].map((t) => (
                  <th key={t}>{t}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td>
                    <b>{r.label}</b>
                    <small>{projectName(data, r.project_id)}</small>
                  </td>
                  <td>
                    <b>
                      {r.harness === 'claude_desktop_code' ? 'Claude Desktop Code' : 'Codex CLI'}
                    </b>
                    <small>{userName(data, r.subject_id)}</small>
                  </td>
                  <td>
                    <span className={`status-pill ${r.status === 'failed' ? 'warning' : ''}`}>
                      {r.status.replaceAll('_', ' ')}
                    </span>
                  </td>
                  <td>
                    {r.usage ? (
                      <>
                        <b>
                          {number(r.usage.input_tokens)} / {number(r.usage.output_tokens)}
                        </b>
                        <small>Measured tokens</small>
                      </>
                    ) : (
                      'Unavailable'
                    )}
                  </td>
                  <td>
                    {r.usage
                      ? `${r.usage.cache_read_tokens === null ? '—' : number(r.usage.cache_read_tokens)} / ${r.usage.cache_write_tokens === null ? '—' : number(r.usage.cache_write_tokens)}`
                      : '—'}
                  </td>
                  <td>
                    {r.usage
                      ? `${number(r.usage.accounting_units)} ${r.harness === 'claude_desktop_code' ? 'model requests' : 'completed turns'}`
                      : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!runs.length && <div className="empty">No local runs registered for this project.</div>}
        <p className="run-note">
          Usage updated{' '}
          {data.observations?.generated_at
            ? new Date(data.observations.generated_at).toLocaleTimeString()
            : 'unavailable'}
          . Browser updates follow the dashboard refresh cadence.
        </p>
      </section>
      <section className="table-panel">
        <div className="table-title">
          <h2>File ownership & work leases</h2>
          <span className="count-chip">
            {leases.filter((l) => !l.finished_at && Date.parse(l.expires_at) > Date.now()).length}{' '}
            active
          </span>
        </div>
        <div className="ownership-grid">
          {leases.map((l) => {
            const run = runs.find((r) => r.credential_id === l.session_id);
            return (
              <article key={l.id}>
                <span className="eyebrow">
                  {projectName(data, l.project_id)} ·{' '}
                  {run?.harness === 'claude_desktop_code' ? 'Claude Desktop Code' : 'Codex CLI'}
                </span>
                <b>
                  {l.finished_at
                    ? 'Completed'
                    : Date.parse(l.expires_at) > Date.now()
                      ? 'Active advisory lease'
                      : 'Expired'}
                </b>
                {l.paths.length ? (
                  l.paths.map((p) => <code key={p}>{p}</code>)
                ) : (
                  <small>No edit paths announced</small>
                )}
                <small>Lease expires {new Date(l.expires_at).toLocaleTimeString()}</small>
              </article>
            );
          })}
        </div>
        <p className="run-note">Leases are advisory.</p>
      </section>
      <ActivityTable data={data} events={events} />
    </div>
  );
}
