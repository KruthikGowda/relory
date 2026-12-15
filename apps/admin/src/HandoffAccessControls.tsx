import { useCallback, useEffect, useState } from 'react';
import { Icon } from './Icons';
import { projectName, timeLabel, userName } from './labels';
import type { Snapshot } from './types';
import './handoff-access.css';

type Access = 'reader' | 'contributor' | 'maintainer' | 'blocked';
type Grant = {
  id: string;
  project_id: string;
  subject_id: string;
  sender_id: string;
  created_at: string;
  expires_at: string | null;
  access: Access;
  status: 'active' | 'expired' | 'blocked';
};
type Change = { id: string; access: Access; days: number; confirming: boolean };
const accessLabels: Record<Access, string> = {
  reader: 'Reader',
  contributor: 'Contributor',
  maintainer: 'Maintainer',
  blocked: 'Blocked',
};
const validGrant = (value: unknown): value is Grant => {
  if (!value || typeof value !== 'object') return false;
  const g = value as Record<string, unknown>;
  return (
    ['id', 'project_id', 'subject_id', 'sender_id', 'created_at'].every(
      (key) => typeof g[key] === 'string',
    ) &&
    (g.expires_at === null || typeof g.expires_at === 'string') &&
    typeof g.access === 'string' &&
    Object.hasOwn(accessLabels, g.access) &&
    ['active', 'expired', 'blocked'].includes(String(g.status))
  );
};

export default function HandoffAccessControls({
  data,
  project,
}: {
  data: Snapshot;
  project: string;
}) {
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [change, setChange] = useState<Change | null>(null);
  const [feedback, setFeedback] = useState('');
  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const response = await fetch('/admin/handoff-access', { cache: 'no-store', signal });
      if (!response.ok) throw Error();
      const body = (await response.json()) as { grants?: unknown };
      if (!Array.isArray(body.grants) || !body.grants.every(validGrant)) throw Error();
      if (signal?.aborted) return;
      setGrants(body.grants);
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

  const save = async () => {
    if (
      !change ||
      (change.access !== 'blocked' &&
        (!Number.isInteger(change.days) || change.days < 1 || change.days > 30))
    )
      return;
    setBusy(true);
    setFeedback('');
    try {
      const response = await fetch('/admin/handoff-access', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: change.id,
          access: change.access,
          ...(change.access === 'blocked' ? {} : { days: change.days }),
        }),
      });
      if (!response.ok) throw Error();
      setFeedback('Temporary access updated.');
    } catch {
      setFeedback('The change could not be confirmed. Check the refreshed access before retrying.');
    } finally {
      setChange(null);
      await load();
      setBusy(false);
    }
  };
  const visible = grants?.filter((g) => !project || g.project_id === project) ?? [];
  const person = (id: string) => {
    const found = data.users?.find((u) => u.id === id);
    return found ? `${userName(data, id)} · ${id.slice(0, 8)}` : id;
  };
  const projectLabel = (id: string) =>
    data.projects.some((p) => p.id === id) ? projectName(data, id) : id;
  return (
    <section className="handoff-access" aria-labelledby="handoff-access-title">
      <div className="handoff-access-heading">
        <div className="handoff-access-intro">
          <span className="project-control-eyebrow">Project permissions</span>
          <h2 id="handoff-access-title">Temporary handoff access</h2>
        </div>
        <button
          className="secondary"
          disabled={loading || busy}
          onClick={() => {
            setChange(null);
            setFeedback('');
            void load();
          }}
        >
          <Icon name="refresh" size={15} /> Refresh
        </button>
      </div>
      <p>Adjust or block temporary project access. Handoff delivery continues independently.</p>
      {loading && <p role="status">Loading temporary access…</p>}
      {unavailable && (
        <p role="alert">Temporary access is unavailable. Refresh before making changes.</p>
      )}
      {feedback && <p role="status">{feedback}</p>}
      {grants && !unavailable && !visible.length && <p>No temporary access grants in this view.</p>}
      {visible.length > 0 && (
        <details>
          <summary>View temporary access grants ({visible.length})</summary>
          {visible.map((grant) => (
            <article className="handoff-access-row" key={grant.id}>
              <div className="handoff-access-row-heading">
                <h3>{person(grant.subject_id)}</h3>
                <span className={`handoff-access-state ${grant.status}`}>{grant.status}</span>
              </div>
              <dl>
                <div>
                  <dt>Project</dt>
                  <dd>{projectLabel(grant.project_id)}</dd>
                </div>
                <div>
                  <dt>Sender</dt>
                  <dd>{person(grant.sender_id)}</dd>
                </div>
                <div>
                  <dt>Access</dt>
                  <dd>{accessLabels[grant.access]}</dd>
                </div>
                <div>
                  <dt>Created</dt>
                  <dd>{timeLabel(grant.created_at)}</dd>
                </div>
                <div>
                  <dt>Expires</dt>
                  <dd>{grant.expires_at ? timeLabel(grant.expires_at) : '—'}</dd>
                </div>
              </dl>
              {change?.id === grant.id ? (
                change.confirming ? (
                  <div
                    className="handoff-access-confirm"
                    role="group"
                    aria-label="Confirm access change"
                  >
                    <p>
                      {change.access === 'blocked'
                        ? `Block temporary access for ${person(grant.subject_id)} to ${projectLabel(grant.project_id)}?`
                        : `Set ${person(grant.subject_id)} to ${accessLabels[change.access]} on ${projectLabel(grant.project_id)} for ${change.days} days?`}
                    </p>
                    <div className="handoff-access-actions">
                      <button disabled={busy || loading || unavailable} onClick={() => void save()}>
                        Confirm change
                      </button>
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() => setChange({ ...change, confirming: false })}
                      >
                        Back
                      </button>
                      <button className="secondary" disabled={busy} onClick={() => setChange(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      setChange({ ...change, confirming: true });
                    }}
                  >
                    <label>
                      Access
                      <select
                        aria-describedby={'handoff-role-' + grant.id}
                        value={change.access}
                        onChange={(event) =>
                          setChange({ ...change, access: event.target.value as Access })
                        }
                      >
                        {Object.entries(accessLabels).map(([value, name]) => (
                          <option key={value} value={value}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <p className="handoff-role-hint" id={'handoff-role-' + grant.id}>
                      {change.access === 'reader' && 'Read available project context.'}
                      {change.access === 'contributor' && 'Read and contribute project context.'}
                      {change.access === 'maintainer' &&
                        'Read, contribute and review project context.'}
                      {change.access === 'blocked' && 'Block this temporary access grant.'}
                    </p>
                    {change.access !== 'blocked' && (
                      <label>
                        Days from change
                        <input
                          type="number"
                          min={1}
                          max={30}
                          step={1}
                          required
                          value={change.days || ''}
                          onChange={(event) =>
                            setChange({ ...change, days: Number(event.target.value) })
                          }
                        />
                      </label>
                    )}
                    <div className="handoff-access-actions">
                      <button disabled={busy || loading || unavailable} type="submit">
                        Review change
                      </button>
                      <button
                        className="secondary"
                        disabled={busy}
                        type="button"
                        onClick={() => setChange(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )
              ) : (
                <div className="handoff-access-actions">
                  <button
                    className="secondary"
                    disabled={busy || loading || unavailable}
                    onClick={() => {
                      setFeedback('');
                      setChange({
                        id: grant.id,
                        access: grant.access === 'blocked' ? 'reader' : grant.access,
                        days: 7,
                        confirming: false,
                      });
                    }}
                  >
                    Adjust access
                  </button>
                  {grant.access !== 'blocked' && (
                    <button
                      className="secondary"
                      disabled={busy || loading || unavailable}
                      onClick={() => {
                        setFeedback('');
                        setChange({ id: grant.id, access: 'blocked', days: 0, confirming: true });
                      }}
                    >
                      Block access
                    </button>
                  )}
                </div>
              )}
            </article>
          ))}
        </details>
      )}
    </section>
  );
}
