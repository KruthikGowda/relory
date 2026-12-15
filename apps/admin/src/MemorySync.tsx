import { useState } from 'react';
import { Icon } from './Icons';
import { projectName, timeLabel } from './labels';
import { workspaceHref } from './workspace-route';
import type { Snapshot } from './types';
import './journeys.css';

const statusLabels = {
  synced: 'Synced',
  unchanged: 'Current',
  needs_review: 'Review needed',
  source_unavailable: 'Source unavailable',
  held: 'Held by policy',
  failed: 'Could not verify',
};
const pageSize = 25;

export default function MemorySync({ data, project }: { data: Snapshot; project: string }) {
  const [status, setStatus] = useState('');
  const [source, setSource] = useState('');
  const [page, setPage] = useState(0);
  const sync = data.memory_sync;
  const scoped = (id: string) => !project || id === project;
  const entries = sync?.entries.filter((e) => scoped(e.project_id)) ?? [];
  const inventory = sync?.discovery.filter((e) => scoped(e.project_id)) ?? [];
  const visible = entries.filter(
    (e) => (!status || e.status === status) && (!source || e.harness === source),
  );
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));
  const currentPage = Math.min(page, pages - 1);
  const attention = entries.filter((e) => !['synced', 'unchanged'].includes(e.status)).length;
  const reset = () => {
    setStatus('');
    setSource('');
    setPage(0);
  };
  return (
    <>
      <section className="table-panel journey-panel">
        <div className="table-title">
          <h2>
            <Icon name="refresh" size={18} /> Memory sync
          </h2>
          {sync && <span className="count-chip">{attention} need attention</span>}
        </div>
        <p className="journey-note">
          {project ? projectName(data, project) : 'All projects'} ·
          {sync ? ' Last checked ' + timeLabel(sync.checked_at) : ' No collector report available.'}
        </p>
        {entries.length > 0 && (
          <div className="journey-toolbar">
            <select
              aria-label="Sync status"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPage(0);
              }}
            >
              <option value="">All statuses</option>
              {[...new Set(entries.map((e) => e.status))].map((s) => (
                <option key={s} value={s}>
                  {statusLabels[s]}
                </option>
              ))}
            </select>
            <select
              aria-label="Sync source"
              value={source}
              onChange={(e) => {
                setSource(e.target.value);
                setPage(0);
              }}
            >
              <option value="">All sources</option>
              {[...new Set(entries.map((e) => e.harness))].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            {(status || source) && (
              <button className="secondary" onClick={reset}>
                Clear filters
              </button>
            )}
          </div>
        )}
        {visible.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  {['Record', 'Source', 'Project', 'Status', 'Last sync'].map((t) => (
                    <th scope="col" key={t}>
                      {t}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map((e) => (
                  <tr key={e.id}>
                    <td>
                      <b>{e.title}</b>
                      {e.version && <small>Version {e.version}</small>}
                    </td>
                    <td>{e.harness}</td>
                    <td>{projectName(data, e.project_id)}</td>
                    <td>
                      <span className="count-chip">{statusLabels[e.status]}</span>
                    </td>
                    <td>{e.synced_at ? timeLabel(e.synced_at) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty">
            {entries.length
              ? 'No entries match these filters.'
              : sync
                ? 'No sync entries in this scope.'
                : 'The collector has not provided a sync report.'}
            {entries.length > 0 && (
              <button className="secondary" onClick={reset}>
                Clear filters
              </button>
            )}
          </div>
        )}
        {pages > 1 && (
          <div className="journey-pagination">
            <span aria-live="polite">
              {currentPage * pageSize + 1}–{Math.min((currentPage + 1) * pageSize, visible.length)}{' '}
              of {visible.length}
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
        <div className="journey-pagination">
          <a href={workspaceHref('memory', project)}>
            View context records <Icon name="arrow" size={14} />
          </a>
        </div>
      </section>
      <section className="table-panel journey-panel">
        <div className="table-title">
          <h2>Source inventory</h2>
        </div>
        <p className="journey-note">
          Counts reflect source discovery. Reviewed items remain local.
        </p>
        {inventory.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  {['Project', 'Source', 'Unreviewed', 'Reviewed and kept local'].map((t) => (
                    <th scope="col" key={t}>
                      {t}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {inventory.map((g) => (
                  <tr key={g.project_id + ':' + g.harness}>
                    <td>{projectName(data, g.project_id)}</td>
                    <td>{g.harness}</td>
                    {g.available ? (
                      <>
                        <td>{g.unreviewed}</td>
                        <td>{g.reviewed ?? '—'}</td>
                      </>
                    ) : (
                      <td colSpan={2}>Source inventory unavailable</td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty">No source inventory reported for this scope.</div>
        )}
      </section>
    </>
  );
}
