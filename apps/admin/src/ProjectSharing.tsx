import { useMemo, useState } from 'react';
import { projectName } from './labels';
import { projectSharingRoutes } from './project-sharing';
import type { Snapshot } from './types';
import './project-controls.css';

export function ProjectSharing({ data, project }: { data: Snapshot; project: string }) {
  const [selected, setSelected] = useState('');
  const [hops, setHops] = useState(2);
  const origin =
    project ||
    (data.projects.some((p) => p.id === selected) ? selected : (data.projects[0]?.id ?? ''));
  const routes = useMemo(() => projectSharingRoutes(data, origin, hops), [data, origin, hops]);
  if (!data.projects.some((p) => p.id === origin)) return null;

  return (
    <details className="project-sharing project-sharing-preview">
      <summary>Preview project sharing routes</summary>
      <p className="project-control-description">
        Preview dependencies in the loaded snapshot. Relory checks the reader and record on every
        request.
      </p>
      <div className="project-sharing-controls">
        <label>
          Starting project
          <select
            value={origin}
            disabled={Boolean(project)}
            onChange={(e) => setSelected(e.target.value)}
          >
            {data.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {projectName(data, p.id)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Dependency depth
          <select value={hops} onChange={(e) => setHops(Number(e.target.value))}>
            <option value={1}>1 hop</option>
            <option value={2}>2 hops</option>
            <option value={3}>3 hops</option>
          </select>
        </label>
      </div>
      {data.truncated && (
        <p className="project-control-notice">
          The snapshot is capped. Some projects or relationships may be missing.
        </p>
      )}
      <div aria-live="polite">
        {routes.length ? (
          <ul className="project-sharing-routes">
            {routes.map((route) => (
              <li key={route.project.id}>
                <strong>
                  {projectName(data, route.project.id)} · {route.hops}{' '}
                  {route.hops === 1 ? 'hop' : 'hops'}
                </strong>
                <span>{route.path.map((id) => projectName(data, id)).join(' → ')}</span>
                {route.relationship === 'indirect' ? (
                  <span>Independent access required</span>
                ) : (
                  <span>
                    {[
                      ...route.enabledPolicies,
                      ...(route.unknownPolicy ? ['Some policy settings are unavailable'] : []),
                    ].join(' · ') || 'Sharing categories disabled'}
                  </span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="project-control-notice">
            No provider routes found at this depth in the loaded snapshot.
          </p>
        )}
      </div>
    </details>
  );
}
