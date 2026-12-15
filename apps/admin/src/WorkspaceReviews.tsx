import { useCallback, useEffect, useState } from 'react';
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
  status: ReviewStatus;
};
type Decision = 'approve' | 'decline';
const statusLabels: Record<ReviewStatus, string> = {
  provisional: 'Provisional',
  overdue: 'Review reminder overdue',
  approved: 'Approved',
  declined: 'Declined',
};
const isReview = (value: unknown): value is ProjectReview => {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === 'string' &&
    typeof row.name === 'string' &&
    typeof row.repository === 'string' &&
    typeof row.created_at === 'string' &&
    typeof row.review_by === 'string' &&
    typeof row.status === 'string' &&
    Object.hasOwn(statusLabels, row.status)
  );
};
function ReviewDate({ value }: { value: string }) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? (
    <span>Unavailable</span>
  ) : (
    <time dateTime={value}>
      {date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
    </time>
  );
}

export default function WorkspaceReviews({
  project,
  onChanged,
}: {
  project: string;
  onChanged: () => void;
}) {
  const [rows, setRows] = useState<ProjectReview[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [choice, setChoice] = useState<{ id: string; decision: Decision } | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const response = await fetch('/admin/workspace-reviews', { cache: 'no-store', signal });
      if (!response.ok) throw Error();
      const body: unknown = await response.json();
      const projects = (body as { projects?: unknown })?.projects;
      if (!Array.isArray(projects) || !projects.every(isReview)) throw Error();
      if (signal?.aborted) return;
      setRows(projects);
      setUnavailable(false);
    } catch {
      if (!signal?.aborted) setUnavailable(true);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  const decide = async () => {
    if (!choice) return;
    setBusy(true);
    setFeedback('');
    try {
      const response = await fetch('/admin/workspace-reviews', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project_id: choice.id, decision: choice.decision }),
      });
      if (!response.ok || (await response.json()).decided !== true) throw Error();
      setFeedback(choice.decision === 'approve' ? 'Project approved.' : 'Project declined.');
      setChoice(null);
      onChanged();
      await load();
    } catch {
      setChoice(null);
      setFeedback(
        'The decision could not be confirmed. Check the refreshed status before trying again.',
      );
      onChanged();
      await load();
    } finally {
      setBusy(false);
    }
  };
  const visible = rows?.filter((row) => !project || row.id === project) ?? [];
  const pending = visible.filter((row) => row.status === 'provisional' || row.status === 'overdue');
  const decided = visible.filter((row) => row.status === 'approved' || row.status === 'declined');
  const renderRow = (row: ProjectReview) => (
    <article className="workspace-review-row" key={row.id}>
      <div className="workspace-review-title">
        <h3>{row.name}</h3>
        <span className={`workspace-review-state ${row.status}`}>{statusLabels[row.status]}</span>
      </div>
      <p className="workspace-review-repo">{row.repository}</p>
      <dl>
        <div>
          <dt>Created</dt>
          <dd>
            <ReviewDate value={row.created_at} />
          </dd>
        </div>
        <div>
          <dt>Review reminder</dt>
          <dd>
            <ReviewDate value={row.review_by} />
          </dd>
        </div>
      </dl>
      {(row.status === 'provisional' || row.status === 'overdue') &&
        (choice?.id === row.id ? (
          <div
            className="workspace-review-confirm"
            role="group"
            aria-label="Confirm project decision"
          >
            <p>
              {choice.decision === 'approve'
                ? `Approve ${row.name}? The project will remain active.`
                : `Decline ${row.name}? This will close the project.`}
            </p>
            <div className="workspace-review-actions">
              <button disabled={busy} onClick={() => void decide()}>
                Confirm {choice.decision}
              </button>
              <button className="secondary" disabled={busy} onClick={() => setChoice(null)}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="workspace-review-actions">
            <button
              disabled={busy || loading || unavailable}
              onClick={() => setChoice({ id: row.id, decision: 'approve' })}
            >
              Approve
            </button>
            <button
              className="secondary"
              disabled={busy || loading || unavailable}
              onClick={() => setChoice({ id: row.id, decision: 'decline' })}
            >
              Decline
            </button>
          </div>
        ))}
    </article>
  );
  return (
    <section className="workspace-reviews" aria-labelledby="workspace-reviews-title">
      <div className="workspace-review-title">
        <div className="workspace-review-heading">
          <span className="project-control-eyebrow">Project governance</span>
          <h2 id="workspace-reviews-title">Project reviews</h2>
        </div>
        <button
          className="secondary"
          disabled={loading || busy}
          onClick={() => {
            setChoice(null);
            setFeedback('');
            void load();
          }}
        >
          <Icon name="refresh" size={15} /> Refresh
        </button>
      </div>
      <p>
        New projects can receive contributions and handoffs immediately. After 30 days, an overdue
        review is a reminder only. Approving keeps the project active and does not grant the
        operator project membership. Declining closes the project.
      </p>
      {project && (
        <p>
          Showing the selected project.{' '}
          <a href={workspaceHref('projects')}>Show all project reviews</a>
        </p>
      )}
      {rows && !unavailable && (
        <div className="workspace-review-count" aria-label="Review summary">
          <strong>{pending.length}</strong> awaiting review
        </div>
      )}
      {loading && <p role="status">Loading project reviews…</p>}
      {unavailable && (
        <p role="alert">
          Project reviews are unavailable. Refresh to retry before making a decision.
        </p>
      )}
      {feedback && <p role="status">{feedback}</p>}
      {rows && !unavailable && !pending.length && <p>No projects awaiting review in this view.</p>}
      {pending.map(renderRow)}
      {decided.length > 0 && (
        <details className="workspace-review-history">
          <summary>Decided projects ({decided.length})</summary>
          {decided.map(renderRow)}
        </details>
      )}
    </section>
  );
}
