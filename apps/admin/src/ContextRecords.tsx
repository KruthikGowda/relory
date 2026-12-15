import { useMemo, useState } from 'react';
import { Icon } from './Icons';
import { projectName, timeLabel } from './labels';
import type { Snapshot } from './types';

const pageSize = 25;
const number = new Intl.NumberFormat('en');
const label = (value: string) => value.replaceAll('_', ' ');

export default function ContextRecords({ data, project }: { data: Snapshot; project: string }) {
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('');
  const [state, setState] = useState('');
  const [page, setPage] = useState(0);

  const records = useMemo(
    () =>
      data.records
        .filter((record) => !project || record.project_id === project)
        .toSorted(
          (a, b) =>
            (Date.parse(b.created_at ?? '') || 0) - (Date.parse(a.created_at ?? '') || 0) ||
            a.id.localeCompare(b.id),
        ),
    [data.records, project],
  );
  const kinds = [...new Set(records.map((record) => record.kind))].sort();
  const states = [...new Set(records.map((record) => record.state))].sort();
  const term = search.trim().toLowerCase();
  const visible = records.filter(
    (record) =>
      (!kind || record.kind === kind) &&
      (!state || record.state === state) &&
      (record.title ?? '').toLowerCase().includes(term),
  );
  const pageCount = Math.ceil(visible.length / pageSize);
  const currentPage = Math.min(page, Math.max(0, pageCount - 1));
  const start = currentPage * pageSize;
  const scopeTotals = data.memory_totals?.filter((row) => !project || row.project_id === project);

  return (
    <section className="table-panel context-catalog">
      <div className="table-title">
        <h2>Context records</h2>
        <span className="catalog-totals">
          {number.format(records.length)} loaded
          {scopeTotals && (
            <>
              {' '}
              · {number.format(scopeTotals.reduce((total, row) => total + row.active, 0))} active
              records
            </>
          )}
        </span>
      </div>
      {data.coverage?.records_truncated && (
        <p className="run-note">
          Title search covers the {data.records.length} records in the snapshot.
        </p>
      )}
      <div className="catalog-toolbar">
        <label className="directory-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            aria-label="Search record titles"
            placeholder="Search record titles"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(0);
            }}
          />
        </label>
        <select
          aria-label="Record type"
          value={kind}
          onChange={(event) => {
            setKind(event.target.value);
            setPage(0);
          }}
        >
          <option value="">All types</option>
          {kinds.map((item) => (
            <option key={item} value={item}>
              {label(item)}
            </option>
          ))}
        </select>
        <select
          aria-label="Record status"
          value={state}
          onChange={(event) => {
            setState(event.target.value);
            setPage(0);
          }}
        >
          <option value="">All statuses</option>
          {states.map((item) => (
            <option key={item} value={item}>
              {label(item)}
            </option>
          ))}
        </select>
      </div>
      {pageCount > 1 && (
        <div className="catalog-pagination">
          <span aria-live="polite">
            {start + 1}–{Math.min(start + pageSize, visible.length)} of {visible.length}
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
            disabled={currentPage >= pageCount - 1}
            onClick={() => setPage(currentPage + 1)}
          >
            Next
          </button>
        </div>
      )}
      {visible.length ? (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                {['Title', 'Project', 'Type', 'Status', 'Updated'].map((heading) => (
                  <th scope="col" key={heading}>
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.slice(start, start + pageSize).map((record) => (
                <tr key={record.id}>
                  <td>
                    <b>{record.title || 'Untitled record'}</b>
                    <small>Version {record.current_version}</small>
                  </td>
                  <td>{projectName(data, record.project_id)}</td>
                  <td className="record-label">{label(record.kind)}</td>
                  <td>
                    <span className="count-chip record-label">{label(record.state)}</span>
                  </td>
                  <td>{timeLabel(record.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="empty">
          {records.length
            ? 'No records match these filters.'
            : 'No records for this project in the snapshot.'}
        </p>
      )}
    </section>
  );
}
