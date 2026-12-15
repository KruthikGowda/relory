import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons';
import { projectName, timeLabel, userName } from './labels';
import { workspaceHref } from './workspace-route';
import './journeys.css';
import type { Snapshot } from './types';

const pageSize = 25;
const number = new Intl.NumberFormat('en');
const label = (value: string) => value.replaceAll('_', ' ');

type RecordBody = {
  id: string;
  project_id: string;
  title: string;
  content: string;
  version: number;
};
type RecordMetadata = Snapshot['records'][number];
const canRead = (record: RecordMetadata) =>
  record.readable === true && (record.state === 'proposed' || record.state === 'accepted');

function RecordReader({
  record,
  data,
  onClose,
}: {
  record: RecordMetadata;
  data: Snapshot;
  onClose: () => void;
}) {
  const [body, setBody] = useState<RecordBody | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const { id, project_id, current_version } = record;

  useEffect(() => {
    heading.current?.focus();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetch('/admin/record', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          cache: 'no-store',
          signal: controller.signal,
          body: JSON.stringify({ project_id, record_id: id }),
        });
        if (!response.ok) throw Error();
        const result = (await response.json()) as { status?: string; record?: Partial<RecordBody> };
        const value = result.record;
        if (
          result.status !== 'ok' ||
          !value ||
          value.id !== id ||
          value.project_id !== project_id ||
          typeof value.title !== 'string' ||
          typeof value.content !== 'string' ||
          typeof value.version !== 'number' ||
          !Number.isSafeInteger(value.version)
        )
          throw Error();
        if (!controller.signal.aborted) setBody(value as RecordBody);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    };
    void load();
    return () => controller.abort();
  }, [id, project_id, current_version, attempt]);

  return (
    <section className="record-reader" aria-labelledby="record-reader-title" id="record-reader">
      <div className="record-reader-heading">
        <div>
          <h3 id="record-reader-title" ref={heading} tabIndex={-1}>
            {body?.title || record.title || 'Record content'}
          </h3>
          <p>
            {projectName(data, project_id)} ·{' '}
            {body ? `Version ${body.version}` : 'Reading current version'}
          </p>
        </div>
        <button className="secondary" onClick={onClose}>
          <Icon name="close" size={15} /> Close
        </button>
      </div>
      {failed ? (
        <div role="alert">
          <p>This record is unavailable or is no longer readable.</p>
          <button
            className="secondary"
            onClick={() => {
              setBody(null);
              setFailed(false);
              setAttempt((value) => value + 1);
            }}
          >
            Retry
          </button>
        </div>
      ) : body ? (
        <>
          <pre className="record-reader-content">{body.content}</pre>
          <button
            className="secondary record-read-button"
            onClick={() => {
              setBody(null);
              setAttempt((value) => value + 1);
            }}
          >
            <Icon name="refresh" size={15} /> Refresh content
          </button>
        </>
      ) : (
        <p role="status">Loading record content…</p>
      )}
    </section>
  );
}

export default function ContextRecords({ data, project }: { data: Snapshot; project: string }) {
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('');
  const [state, setState] = useState('');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<{ id: string; project_id: string } | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);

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
  const selectedRecord = selected
    ? records.find(
        (record) =>
          record.id === selected.id && record.project_id === selected.project_id && canRead(record),
      )
    : undefined;
  useEffect(() => {
    if (selected && !selectedRecord) setSelected(null);
  }, [selected, selectedRecord]);
  const closeReader = () => {
    setSelected(null);
    trigger.current?.focus();
    trigger.current = null;
  };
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
    <section className="table-panel journey-panel context-catalog">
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
      <p className="journey-note">
        {project ? projectName(data, project) : 'All projects'} · Search and filters cover loaded
        records.
        {data.coverage?.records_truncated && ' The snapshot is limited and may omit older records.'}
      </p>
      <div className="catalog-toolbar">
        <label className="directory-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            aria-label="Search record titles"
            placeholder="Search record titles"
            value={search}
            onChange={(event) => {
              setSelected(null);
              setSearch(event.target.value);
              setPage(0);
            }}
          />
        </label>
        <select
          aria-label="Record type"
          value={kind}
          onChange={(event) => {
            setSelected(null);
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
            setSelected(null);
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
        {(search || kind || state) && (
          <button
            className="secondary"
            onClick={() => {
              setSelected(null);
              setSearch('');
              setKind('');
              setState('');
              setPage(0);
            }}
          >
            Clear filters
          </button>
        )}
      </div>
      {pageCount > 1 && (
        <div className="catalog-pagination">
          <span aria-live="polite">
            {start + 1}–{Math.min(start + pageSize, visible.length)} of {visible.length}
          </span>
          <button
            className="secondary"
            disabled={currentPage === 0}
            onClick={() => {
              setSelected(null);
              setPage(currentPage - 1);
            }}
          >
            Previous
          </button>
          <button
            className="secondary"
            disabled={currentPage >= pageCount - 1}
            onClick={() => {
              setSelected(null);
              setPage(currentPage + 1);
            }}
          >
            Next
          </button>
        </div>
      )}
      {selectedRecord && (
        <RecordReader
          key={`${selectedRecord.project_id}:${selectedRecord.id}:${selectedRecord.current_version}`}
          record={selectedRecord}
          data={data}
          onClose={closeReader}
        />
      )}
      {visible.length ? (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                {['Title', 'Project', 'Type', 'Status', 'Created'].map((heading) => (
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
                    <details className="references">
                      <summary>
                        <Icon name="chevron" size={14} />
                        Record details
                      </summary>
                      <div>
                        <small>Audience · {label(record.audience)}</small>
                        {record.created_by && (
                          <small>Author · {userName(data, record.created_by)}</small>
                        )}
                        <small className="technical-id">{record.id}</small>
                      </div>
                    </details>
                    {canRead(record) && (
                      <button
                        className="secondary record-read-button"
                        aria-label={`Read content for ${record.title || 'untitled record'}`}
                        aria-expanded={
                          selectedRecord?.id === record.id &&
                          selectedRecord.project_id === record.project_id
                        }
                        onClick={(event) => {
                          trigger.current = event.currentTarget;
                          setSelected({ id: record.id, project_id: record.project_id });
                        }}
                      >
                        Read content
                      </button>
                    )}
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
        <div className="empty">
          {records.length
            ? 'No records match these filters.'
            : 'No records for this scope in the snapshot.'}
          {records.length > 0 && (
            <button
              className="secondary"
              onClick={() => {
                setSelected(null);
                setSearch('');
                setKind('');
                setState('');
                setPage(0);
              }}
            >
              Clear filters
            </button>
          )}
          {!records.length && <a href={workspaceHref('sync', project)}>Check memory sync</a>}
        </div>
      )}
    </section>
  );
}
