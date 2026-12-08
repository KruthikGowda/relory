import { useMemo } from 'react';
import { BarChart, Bar, XAxis, Tooltip, ResponsiveContainer } from 'recharts';
import type { Snapshot } from './types';
import { eventSummary } from './graph-model';
import { Icon } from './Icons';

export default function Insights({ data, project }: { data: Snapshot; project: string }) {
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
      time: new Date(start + i * step).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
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
    <div className="insights-grid">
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
        <small>Time range of the loaded event sample.</small>
      </article>
      <article className="insight-card latency-card">
        <div className="insight-heading">
          <h3>
            <Icon name="clock" size={16} />
            Response time
          </h3>
          <span>Tool dispatch</span>
        </div>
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
        <small>
          From {events.length} loaded events; includes outcomes and transport operations. Excludes
          model time.
        </small>
      </article>
      <article className="insight-card">
        <div className="insight-heading">
          <h3>
            <Icon name="layers" size={16} />
            Operation mix
          </h3>
          <span>Sample</span>
        </div>
        <div className="operation-mix">
          {operations.length ? (
            operations.map(([name, count]) => (
              <div key={name}>
                <div>
                  <span title={name}>{name}</span>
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
  );
}
