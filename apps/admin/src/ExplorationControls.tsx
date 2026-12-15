import { useCallback, useEffect, useState } from 'react';
import { projectName, timeLabel, userName } from './labels';
import type { Snapshot } from './types';
import './project-controls.css';

type Role = 'reader' | 'contributor' | 'maintainer';
type Limits = Record<Role, number>;
type Control = {
  project_id: string;
  truncated: boolean;
  limits: Limits | null;
  members: { subject_id: string; role: Role; targets: string[] }[];
  exceptions: {
    target_id: string;
    subject_id: string;
    role: Role;
    max_hops: number;
    expires_at: string;
  }[];
};
const roles: Role[] = ['reader', 'contributor', 'maintainer'];
const defaults: Limits = { reader: 1, contributor: 2, maintainer: 3 };

export function ExplorationControls({ data, project }: { data: Snapshot; project: string }) {
  const [selected, setSelected] = useState('');
  const origin =
    project ||
    (data.projects.some((p) => p.id === selected) ? selected : (data.projects[0]?.id ?? ''));
  const [control, setControl] = useState<Control | null>(null);
  const [limits, setLimits] = useState<Limits>(defaults);
  const [subject, setSubject] = useState('');
  const [target, setTarget] = useState('');
  const [minutes, setMinutes] = useState(15);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setControl(null);
    setSubject('');
    setTarget('');
    setConfirmed(false);
    setMessage('');
    if (!origin) return () => abort.abort();
    void fetch('/admin/exploration/' + encodeURIComponent(origin), {
      cache: 'no-store',
      signal: abort.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw Error();
        const next = (await response.json()) as Control;
        if (next.project_id !== origin) throw Error();
        if (abort.signal.aborted) return;
        setControl(next);
        setLimits(next.limits ?? defaults);
      })
      .catch(() => {
        if (!abort.signal.aborted)
          setMessage('Exploration controls are unavailable for this project.');
      });
    return () => abort.abort();
  }, [origin, reload]);
  const mutate = useCallback(async (path: string, body: object) => {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/admin/exploration/' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw Error();
      setReload((n) => n + 1);
    } catch {
      setMessage(
        'The change could not be applied. Reload and check current memberships and limits.',
      );
    } finally {
      setBusy(false);
    }
  }, []);
  const member = control?.members.find((m) => m.subject_id === subject);
  const eligible = !!member && !!control?.limits && [1, 2].includes(control.limits[member.role]);
  if (!origin) return null;
  return (
    <details className="project-sharing exploration-controls">
      <summary>Manage exploration limits</summary>
      <p className="project-control-description">
        Limits apply to explicit exploration. Existing project and source permissions still apply.
      </p>
      <label>
        Starting project{' '}
        <select
          value={origin}
          disabled={!!project || busy}
          onChange={(e) => setSelected(e.target.value)}
        >
          {data.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {projectName(data, p.id)}
            </option>
          ))}
        </select>
      </label>
      <p role="status">{message}</p>
      {control && (
        <>
          {control.truncated && (
            <p>
              Some members, destinations or exceptions are outside this view. Use the operator CLI
              for those entries.
            </p>
          )}
          <p>
            {control.limits
              ? 'Role ceilings are configured.'
              : 'No ceilings configured. Existing membership-based exploration applies.'}
          </p>
          <h3>Role ceilings</h3>
          <form
            className="project-ceiling-form"
            onSubmit={(e) => {
              e.preventDefault();
              void mutate('limits', { project_id: origin, ...limits });
            }}
          >
            {roles.map((role) => (
              <label key={role}>
                {role}{' '}
                <select
                  value={limits[role]}
                  disabled={busy}
                  onChange={(e) => setLimits({ ...limits, [role]: Number(e.target.value) })}
                >
                  {[0, 1, 2, 3].map((n) => (
                    <option key={n} value={n}>
                      {n} {n === 1 ? 'hop' : 'hops'}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            <button disabled={busy} type="submit">
              Save ceilings
            </button>
          </form>
          <h3>Temporary exception</h3>
          <p>
            Add one hop for a current member and destination for up to 30 minutes. A zero ceiling
            cannot be extended.
          </p>
          <form
            className="project-exception-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (eligible && member && target && confirmed)
                void mutate('exception', {
                  project_id: origin,
                  target_id: target,
                  subject_id: subject,
                  role: member.role,
                  minutes,
                });
            }}
          >
            <label>
              Member{' '}
              <select
                value={subject}
                disabled={busy}
                onChange={(e) => {
                  setSubject(e.target.value);
                  setTarget('');
                  setConfirmed(false);
                }}
              >
                <option value="">Select a member</option>
                {control.members.map((m) => (
                  <option key={m.subject_id} value={m.subject_id}>
                    {userName(data, m.subject_id)} · {m.role}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Destination{' '}
              <select
                value={target}
                disabled={busy || !eligible}
                onChange={(e) => {
                  setTarget(e.target.value);
                  setConfirmed(false);
                }}
              >
                <option value="">Select a destination</option>
                {member?.targets.map((id) => (
                  <option key={id} value={id}>
                    {projectName(data, id)} ({id.slice(0, 8)})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Minutes{' '}
              <input
                type="number"
                min={1}
                max={30}
                step={1}
                required
                value={minutes || ''}
                onChange={(e) => setMinutes(Number(e.target.value))}
                disabled={busy}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={confirmed}
                disabled={busy || !target}
                onChange={(e) => setConfirmed(e.target.checked)}
              />{' '}
              <span>I have confirmed the member, destination and need for access.</span>
            </label>
            <button type="submit" disabled={busy || !eligible || !target || !confirmed}>
              Set exception
            </button>
          </form>
          <h3>Exceptions</h3>
          {control.exceptions.length ? (
            <ul className="project-exception-list">
              {control.exceptions.map((entry) => {
                const current = control.members.find((m) => m.subject_id === entry.subject_id);
                const inactive =
                  new Date(entry.expires_at).getTime() <= Date.now() ||
                  current?.role !== entry.role ||
                  !current.targets.includes(entry.target_id);
                return (
                  <li key={entry.subject_id + entry.target_id}>
                    {userName(data, entry.subject_id)} → {projectName(data, entry.target_id)} ·{' '}
                    {entry.role} · {entry.max_hops} hops · {inactive ? 'Inactive' : 'Expires'}{' '}
                    {timeLabel(entry.expires_at)}{' '}
                    <button
                      disabled={busy}
                      type="button"
                      onClick={() =>
                        void mutate('revoke', {
                          project_id: origin,
                          target_id: entry.target_id,
                          subject_id: entry.subject_id,
                        })
                      }
                    >
                      Revoke
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p>No exceptions recorded.</p>
          )}
        </>
      )}
    </details>
  );
}
