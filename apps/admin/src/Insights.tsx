import { useMemo } from 'react';
import { BarChart, Bar, XAxis, Tooltip, ResponsiveContainer } from 'recharts';
import type { Snapshot } from './types';
import { eventSummary } from './graph-model';
import { Icon } from './Icons';
import { projectName } from './labels';
import './secondary-views.css';

export default function Insights({ data, project }: { data: Snapshot; project: string }) {
  const knowledgeCoverage = useMemo(
    () => (data.knowledge_coverage ?? []).filter((row) => !project || row.project_id === project),
    [data.knowledge_coverage, project],
  );
  const knowledgeTotals = useMemo(
    () =>
      knowledgeCoverage.reduce(
        (totals, row) => ({
          eligible: totals.eligible + row.eligible,
          indexed: totals.indexed + row.indexed,
          linked: totals.linked + row.linked,
          mapped: totals.mapped + row.mapped,
          structured: totals.structured + row.structured,
          accepted: totals.accepted + row.accepted,
          contracts: totals.contracts + row.contracts,
          decisions: totals.decisions + row.decisions,
          expiring: totals.expiring + row.expiring,
        }),
        {
          eligible: 0,
          indexed: 0,
          linked: 0,
          mapped: 0,
          structured: 0,
          accepted: 0,
          contracts: 0,
          decisions: 0,
          expiring: 0,
        },
      ),
    [knowledgeCoverage],
  );
  const events = useMemo(
    () => data.events.filter((e) => !project || e.project_id === project),
    [data.events, project],
  );
  const summary = eventSummary(events);
  const histogram = useMemo(() => {
    const timestamps = events.map((e) => new Date(e.created_at).getTime()).filter(Number.isFinite);
    if (!timestamps.length) return [];
    const start = Math.min(...timestamps);
    const end = Math.max(...timestamps);
    const step = Math.max(1000, Math.ceil((end - start + 1) / 12));
    const bins = Array.from({ length: 12 }, (_, i) => ({
      time: new Date(start + i * step).toLocaleString([], {
        ...(end - start >= 86400000 ? ({ month: 'short', day: 'numeric' } as const) : {}),
        hour: '2-digit',
        minute: '2-digit',
        ...(end - start < 60000 ? ({ second: '2-digit' } as const) : {}),
      }),
      accepted: 0,
      other: 0,
    }));
    events.forEach((e) => {
      const index = Math.min(11, Math.floor((new Date(e.created_at).getTime() - start) / step));
      if (bins[index]) bins[index][e.outcome === 'ok' ? 'accepted' : 'other']++;
    });
    return bins;
  }, [events]);
  const operations = useMemo(() => {
    const counts = new Map<string, number>();
    events.forEach((e) => counts.set(e.operation, (counts.get(e.operation) ?? 0) + 1));
    return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4);
  }, [events]);
  return (
    <div className="secondary-views secondary-insights">
      <section className="knowledge-coverage" aria-labelledby="knowledge-coverage-title">
        <div className="knowledge-coverage-heading">
          <div>
            <p className="coverage-eyebrow">Knowledge quality</p>
            <h2 id="knowledge-coverage-title">Coverage &amp; gaps</h2>
            <p>
              {project
                ? 'Authorized memory signals for ' + projectName(data, project) + '.'
                : 'Authorized memory signals across the loaded project scope.'}{' '}
              Links and legacy file paths are inferred.{' '}
              {data.project_memory_retained &&
                'Project memories stay until replaced or removed. Handoffs and explicit validity windows still expire.'}
            </p>
          </div>
          <span className="coverage-scope">
            {knowledgeCoverage.length
              ? knowledgeCoverage.length +
                ' ' +
                (knowledgeCoverage.length === 1 ? 'project' : 'projects')
              : 'No coverage data'}
          </span>
        </div>
        {knowledgeCoverage.length ? (
          <>
            <div className="knowledge-metrics" aria-label="Knowledge coverage totals">
              <div className="knowledge-metric">
                <span>Indexed</span>
                <strong>
                  {knowledgeTotals.indexed}
                  <small>/{knowledgeTotals.eligible}</small>
                </strong>
                <progress
                  max={Math.max(knowledgeTotals.eligible, 1)}
                  value={Math.min(knowledgeTotals.indexed, knowledgeTotals.eligible)}
                  aria-label={
                    knowledgeTotals.indexed +
                    ' of ' +
                    knowledgeTotals.eligible +
                    ' eligible records indexed'
                  }
                />
                <em>
                  {Math.max(knowledgeTotals.eligible - knowledgeTotals.indexed, 0)} missing index
                  entries
                </em>
              </div>
              <div className="knowledge-metric">
                <span>Inferred links</span>
                <strong>{knowledgeTotals.linked}</strong>
                <em>Navigation hints, not access grants</em>
              </div>
              <div className="knowledge-metric">
                <span>Mapped records</span>
                <strong>{knowledgeTotals.mapped}</strong>
                <em>
                  {Math.max(knowledgeTotals.eligible - knowledgeTotals.mapped, 0)} missing mapping;
                  legacy paths included
                </em>
              </div>
              <div className="knowledge-metric">
                <span>Accepted</span>
                <strong>
                  {knowledgeTotals.accepted}
                  <small>/{knowledgeTotals.eligible}</small>
                </strong>
                <em>
                  {knowledgeTotals.structured} structured field · {knowledgeTotals.contracts}{' '}
                  contracts · {knowledgeTotals.decisions} decisions
                </em>
              </div>
              <div className="knowledge-metric knowledge-metric-warning">
                <span>Expiring in 7 days</span>
                <strong>{knowledgeTotals.expiring}</strong>
                <em>Check before these records fall out of scope</em>
              </div>
            </div>
            <div className="knowledge-coverage-table-wrap">
              <table className="knowledge-coverage-table">
                <caption className="sr-only">Knowledge coverage by authorized project</caption>
                <thead>
                  <tr>
                    <th scope="col">Project</th>
                    <th scope="col">Indexed</th>
                    <th scope="col">Mapping gap</th>
                    <th scope="col">Accepted</th>
                    <th scope="col">7-day expiry</th>
                  </tr>
                </thead>
                <tbody>
                  {knowledgeCoverage.map((row) => {
                    const indexGap = Math.max(row.eligible - row.indexed, 0);
                    const mappingGap = Math.max(row.eligible - row.mapped, 0);
                    return (
                      <tr key={row.project_id}>
                        <th scope="row">{projectName(data, row.project_id)}</th>
                        <td>
                          <strong>
                            {row.indexed}/{row.eligible}
                          </strong>
                          {indexGap > 0 && <small>{indexGap} missing</small>}
                        </td>
                        <td>
                          <strong className={mappingGap ? 'coverage-gap' : 'coverage-good'}>
                            {mappingGap}
                          </strong>
                          <small>{row.linked} inferred links</small>
                        </td>
                        <td>
                          <strong>
                            {row.accepted}/{row.eligible}
                          </strong>
                          <small>{row.structured} structured field</small>
                        </td>
                        <td>
                          <strong className={row.expiring ? 'coverage-gap' : 'coverage-good'}>
                            {row.expiring}
                          </strong>
                          <small>{row.expiring ? 'check soon' : 'none due soon'}</small>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <div className="knowledge-coverage-empty">
            <Icon name="layers" size={18} />
            <p>Coverage will appear when the operator snapshot includes knowledge index metrics.</p>
          </div>
        )}
      </section>
      <div className="insights-grid" aria-label="Loaded event sample insights">
        <article className="insight-card throughput-card">
          <div className="insight-heading">
            <h3>
              <Icon name="activity" size={16} />
              Activity pulse
            </h3>
            <span>{events.length} sampled events</span>
          </div>
          <div
            className="pulse-chart"
            role="img"
            aria-label={`${events.filter((e) => e.outcome === 'ok').length} successful and ${events.filter((e) => e.outcome !== 'ok').length} denied or error events, grouped across the loaded sample's time range.`}
          >
            {histogram.length ? (
              <ResponsiveContainer width="100%" height={115} minWidth={0}>
                <BarChart
                  data={histogram}
                  barCategoryGap="35%"
                  margin={{ left: 0, right: 0, top: 8, bottom: 0 }}
                >
                  <XAxis
                    dataKey="time"
                    tick={{ fontSize: 11, fill: '#4f6057' }}
                    tickLine={false}
                    axisLine={false}
                    interval="preserveStartEnd"
                    minTickGap={70}
                  />
                  <Tooltip
                    cursor={{ fill: '#edf3ee' }}
                    contentStyle={{ fontSize: 11, border: '1px solid #dce5dd', borderRadius: 8 }}
                  />
                  <Bar
                    dataKey="accepted"
                    name="Successful"
                    stackId="a"
                    fill="#508c76"
                    radius={[2, 2, 0, 0]}
                    isAnimationActive={false}
                  />
                  <Bar
                    dataKey="other"
                    name="Denied / error"
                    stackId="a"
                    fill="#d39f62"
                    radius={[2, 2, 0, 0]}
                    isAnimationActive={false}
                  />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <p className="empty-chart">Activity will appear after an authenticated operation.</p>
            )}
          </div>
          {histogram.length > 0 && (
            <ul className="pulse-legend">
              <li>
                <span />
                Successful
              </li>
              <li>
                <span />
                Denied or error
              </li>
            </ul>
          )}
        </article>
        <article className="insight-card latency-card">
          <div className="insight-heading">
            <h3>
              <Icon name="clock" size={16} />
              Server response time
            </h3>
          </div>
          <p className="insight-sample-note">Percentiles across {events.length} loaded events.</p>
          <div className="latency-values">
            <div>
              <span>p50</span>
              <strong>
                {summary.p50 ?? '—'}
                <small>ms</small>
              </strong>
            </div>
            <div>
              <span>p95</span>
              <strong>
                {summary.p95 ?? '—'}
                <small>ms</small>
              </strong>
            </div>
          </div>
        </article>
        <article className="insight-card">
          <div className="insight-heading">
            <h3>
              <Icon name="layers" size={16} />
              Operation mix
            </h3>
          </div>
          <p className="insight-sample-note">Most frequent operations in the loaded sample.</p>
          <div className="operation-mix">
            {operations.length ? (
              operations.map(([name, count]) => (
                <div key={name}>
                  <div>
                    <span title={name}>{name.replaceAll(/[_.]/g, ' ')}</span>
                    <b>{count}</b>
                  </div>
                  <span className="mix-track">
                    <span style={{ width: `${(count / events.length) * 100}%` }} />
                  </span>
                </div>
              ))
            ) : (
              <p className="empty-chart">No operations in this scope.</p>
            )}
          </div>
        </article>
      </div>
    </div>
  );
}
