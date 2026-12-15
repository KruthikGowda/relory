import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './Icons';
import { workspaceHref } from './workspace-route';
import './workspace-reviews.css';

type ReviewStatus = 'provisional' | 'overdue' | 'approved' | 'declined';
type ProjectReview = {
  id: string;
  name: string;
  repository: string;
  created_at: string;
  review_by: string;
  decided_at?: string | null;
  status: ReviewStatus;
};
type Decision = 'approve' | 'decline';
const statusLabels: Record<ReviewStatus, string> = {
  provisional: 'Provisional',
  overdue: 'Overdue',
  approved: 'Approved',
  declined: 'Declined',
};
const isPending = (row: ProjectReview) => row.status === 'provisional' || row.status === 'overdue';
const isReview = (value: unknown): value is ProjectReview => {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === 'string' &&
    typeof row.name === 'string' &&
    typeof row.repository === 'string' &&
    typeof row.created_at === 'string' &&
    typeof row.review_by === 'string' &&
    (row.decided_at == null || typeof row.decided_at === 'string') &&
    typeof row.status === 'string' &&
    Object.hasOwn(statusLabels, row.status)
  );
};
function ReviewDate({ value }: { value?: string | null }) {
  const date = new Date(value ?? '');
  return Number.isNaN(date.getTime()) ? (
    <span>Unavailable</span>
  ) : (
    <time dateTime={value ?? undefined}>
      {date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
    </time>
  );
}

const pageSize = 6;

export default function WorkspaceReviews({
  project,
  onChanged,
}: {
  project: string;
  onChanged: () => void;
}) {
  const [rows, setRows] = useState<ProjectReview[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [choice, setChoice] = useState<{ id: string; decision: Decision } | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; error: boolean } | null>(null);
  const [history, setHistory] = useState(false);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(pageSize);
  const confirmation = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLParagraphElement>(null);
  const initiatingButton = useRef<HTMLButtonElement>(null);
  const read = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    const { signal } = controller;
    setLoading(true);
    try {
      const response = await fetch('/admin/workspace-reviews', { cache: 'no-store', signal });
      if (!response.ok) throw Error();
      const body: unknown = await response.json();
      const projects = (body as { projects?: unknown })?.projects;
      if (!Array.isArray(projects) || !projects.every(isReview)) throw Error();
      if (signal.aborted) return;
      setRows(projects);
      setUnavailable(false);
    } catch {
      if (!signal.aborted) setUnavailable(true);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
    return () => read.current?.abort();
  }, [load]);
  useEffect(() => {
    if (choice) confirmation.current?.focus();
  }, [choice]);
  useEffect(() => {
    if (feedback) result.current?.focus();
  }, [feedback]);
  const cancel = () => {
    setChoice(null);
    initiatingButton.current?.focus();
  };
  const decide = async (row: ProjectReview) => {
    if (!choice || choice.id !== row.id || !isPending(row) || busy || loading || unavailable)
      return;
    setBusy(true);
    setFeedback(null);
    try {
      const response = await fetch('/admin/workspace-reviews', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project_id: choice.id, decision: choice.decision }),
      });
      if (!response.ok || (await response.json()).decided !== true) throw Error();
      setFeedback({
        message:
          choice.decision === 'approve'
            ? `${row.name} approved. The project remains active.`
            : `${row.name} declined. The project is closed.`,
        error: false,
      });
    } catch {
      setFeedback({
        message: `Could not confirm the decision for ${row.name}. Check its current status before trying again.`,
        error: true,
      });
    }
    setChoice(null);
    onChanged();
    await load();
    setBusy(false);
  };
  const visible = rows?.filter((row) => !project || row.id === project) ?? [];
  const pending = visible
    .filter(isPending)
    .sort((a, b) => Date.parse(a.review_by) - Date.parse(b.review_by));
  const decided = visible
    .filter((row) => !isPending(row))
    .sort((a, b) => (Date.parse(b.decided_at ?? '') || 0) - (Date.parse(a.decided_at ?? '') || 0));
  const term = search.trim().toLowerCase();
  const list = (history ? decided : pending).filter((row) =>
    [row.name, row.repository, statusLabels[row.status]].some((value) =>
      value.toLowerCase().includes(term),
    ),
  );
  const switchList = (showHistory: boolean) => {
    setChoice(null);
    setSearch('');
    setLimit(pageSize);
    setHistory(showHistory);
  };
  const renderRow = (row: ProjectReview) => (
    <article className="workspace-review-row" data-decided={!isPending(row)} key={row.id}>
      <div className="workspace-review-identity">
        <div className="workspace-review-title">
          <h3>{row.name}</h3>
          <span className={`workspace-review-state ${row.status}`}>{statusLabels[row.status]}</span>
        </div>
        {row.name !== row.repository && (
          <p className="workspace-review-repo">
            <Icon name="link" size={14} />
            {row.repository}
          </p>
        )}
      </div>
      <dl>
        <div>
          <dt>Created</dt>
          <dd>
            <ReviewDate value={row.created_at} />
          </dd>
        </div>
        <div>
          <dt>{isPending(row) ? 'Review by' : 'Decision date'}</dt>
          <dd>
            <ReviewDate value={isPending(row) ? row.review_by : row.decided_at} />
          </dd>
        </div>
      </dl>
      {isPending(row) && (
        <>
          <div
            className="workspace-review-actions"
            role="group"
            aria-label={`Actions for ${row.name}`}
          >
            {(['approve', 'decline'] as const).map((decision) => (
              <button
                key={decision}
                type="button"
                className={decision === 'decline' ? 'secondary' : undefined}
                disabled={busy || loading || unavailable}
                aria-expanded={choice?.id === row.id && choice.decision === decision}
                onClick={(event) => {
                  if (choice?.id === row.id && choice.decision === decision) {
                    cancel();
                    return;
                  }
                  initiatingButton.current = event.currentTarget;
                  setFeedback(null);
                  setChoice({ id: row.id, decision });
                }}
              >
                {decision === 'approve' ? 'Approve' : 'Decline'}
              </button>
            ))}
          </div>
          {choice?.id === row.id && (
            <div
              ref={confirmation}
              className={`workspace-review-confirm ${choice.decision}`}
              role="group"
              aria-labelledby="workspace-decision-prompt"
              tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !busy) cancel();
              }}
            >
              <p id="workspace-decision-prompt">
                {choice.decision === 'approve'
                  ? `Approve ${row.name}? The project stays active. Your project access stays the same.`
                  : `Decline ${row.name}? This closes the project and stops contributions and handoffs.`}
              </p>
              <div className="workspace-review-actions">
                <button type="button" className="secondary" disabled={busy} onClick={cancel}>
                  Cancel
                </button>
                <button
                  type="button"
                  className={choice.decision === 'decline' ? 'danger-button' : undefined}
                  disabled={busy || loading || unavailable}
                  onClick={() => void decide(row)}
                >
                  {busy
                    ? 'Saving…'
                    : choice.decision === 'approve'
                      ? 'Confirm approval'
                      : 'Confirm decline'}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </article>
  );
  return (
    <section className="workspace-reviews" aria-labelledby="workspace-reviews-title">
      <div className="workspace-review-title">
        <div className="workspace-review-heading">
          <h2 id="workspace-reviews-title" tabIndex={-1}>
            Project reviews
          </h2>
        </div>
        <button
          type="button"
          className="secondary"
          disabled={loading || busy}
          onClick={() => {
            setChoice(null);
            setFeedback(null);
            void load();
          }}
        >
          <Icon name="refresh" size={15} /> {loading && rows ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
      <p className="workspace-review-intro">
        New projects are active immediately. The 30-day review reminder never blocks contributions
        or handoffs.
      </p>
      {project && (
        <p className="workspace-review-scope">
          Selected project only. <a href={workspaceHref('projects')}>View all reviews</a>
        </p>
      )}
      {loading && !rows && <p role="status">Loading project reviews…</p>}
      {unavailable && (
        <p className="workspace-review-notice" role="alert">
          Project reviews are unavailable. Refresh before making a decision.
        </p>
      )}
      {feedback && (
        <p
          className="workspace-review-notice"
          role={feedback.error ? 'alert' : 'status'}
          ref={result}
          tabIndex={-1}
        >
          <Icon name={feedback.error ? 'warning' : 'check'} size={16} />
          <span>{feedback.message}</span>
        </p>
      )}
      {rows && !unavailable && (
        <>
          <div className="workspace-review-controls">
            <div className="workspace-review-switch" role="group" aria-label="Review status">
              <button
                className="secondary"
                type="button"
                disabled={busy}
                aria-pressed={!history}
                onClick={() => switchList(false)}
              >
                Pending <span>{pending.length}</span>
              </button>
              <button
                className="secondary"
                type="button"
                disabled={busy}
                aria-pressed={history}
                onClick={() => switchList(true)}
              >
                History <span>{decided.length}</span>
              </button>
            </div>
            {((history ? decided : pending).length > pageSize || search) && (
              <label className="directory-search">
                <Icon name="search" size={16} />
                <input
                  type="search"
                  disabled={busy}
                  aria-label="Search project reviews"
                  placeholder="Project, repository or status"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setChoice(null);
                    setLimit(pageSize);
                  }}
                />
              </label>
            )}
          </div>
          <div className="workspace-review-list" aria-busy={loading || busy}>
            {list.slice(0, limit).map(renderRow)}
            {!list.length && (
              <div className="workspace-review-empty">
                <Icon name={term ? 'search' : history ? 'clock' : 'check'} size={17} />
                <span>
                  {term
                    ? 'No reviews match this search.'
                    : history
                      ? 'No recorded decisions in this view.'
                      : 'No projects awaiting review in this view.'}
                </span>
                {term && (
                  <button className="secondary" type="button" onClick={() => setSearch('')}>
                    Clear search
                  </button>
                )}
              </div>
            )}
            {list.length > limit && (
              <button
                className="secondary"
                type="button"
                onClick={() => setLimit((n) => n + pageSize)}
              >
                Show {Math.min(list.length - limit, pageSize)} more ({list.length - limit}{' '}
                remaining)
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
