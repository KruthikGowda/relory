import type { CredentialMetadata, Snapshot } from './types';
import { userName } from './labels';
import { Icon } from './Icons';
const family = (s: string) =>
  ({
    claude: 'Claude Code',
    codex: 'Codex',
    pi: 'Pi',
    chatgpt: 'ChatGPT',
    unknown: 'Unattributed requests',
    other: 'Other client',
  })[s] ?? s;
export function TokenTree({
  credential: c,
  data,
  onRevoke,
  busy = false,
}: {
  credential: CredentialMetadata;
  data: Snapshot;
  onRevoke?: (id: string) => void;
  busy?: boolean;
}) {
  const harnesses = c.connections.filter((x) => x.client_family !== 'unknown').length;
  const revoked = Boolean(c.revoked_at),
    expired = Date.parse(c.expires_at) <= Date.now();
  const disabled = data.users?.find((u) => u.id === c.subject_id)?.disabled;
  return (
    <details className="table-panel credential-tree">
      <summary>
        <span className="credential-identity">
          <span className="credential-glyph">
            <Icon name="key" size={18} />
          </span>
          <span className="credential-label">
            <b>{c.name}</b>
            <small>
              {userName(data, c.subject_id)} · {harnesses}{' '}
              {harnesses === 1 ? 'harness type' : 'harness types'}
            </small>
          </span>
        </span>
        <span className="credential-summary-end">
          <span className={`status-pill ${revoked || expired || disabled ? 'warning' : ''}`}>
            {revoked ? 'Revoked' : expired ? 'Expired' : disabled ? 'Owner disabled' : 'Unexpired'}
          </span>
          <span className="disclosure-arrow">
            <Icon name="chevron" size={18} />
          </span>
        </span>
      </summary>
      <div className="credential-children">
        <p className="credential-lifetime">
          Expires {new Date(c.expires_at).toLocaleString()} ·{' '}
          {c.include_future_projects ? 'Current + future projects' : 'Selected projects'}
        </p>
        {c.connections.map((h) => (
          <details key={h.client_family} className="harness-child">
            <summary>
              <span className="harness-identity">
                <Icon name="bot" size={18} />
                <span>
                  <b>{family(h.client_family)}</b>
                  <small>Client-reported</small>
                </span>
              </span>
              <span className="harness-summary-end">
                <span className="harness-count">
                  {h.calls} {h.calls === 1 ? 'request' : 'requests'}
                </span>
                <span className="disclosure-arrow">
                  <Icon name="chevron" size={16} />
                </span>
              </span>
            </summary>
            <p className="harness-timestamps">
              First seen {new Date(h.first_seen).toLocaleString()} · Last seen{' '}
              {new Date(h.last_seen).toLocaleString()}
            </p>
          </details>
        ))}
        {!c.connections.length && <p>No harness activity observed yet.</p>}
        <div className="profile-projects">
          <h4>Observed project work</h4>
          {!c.projects.length && <p>No project operations observed yet.</p>}
          {c.projects.map((p) => (
            <span className="count-chip" key={p.id}>
              {p.name} · {p.calls} operations
            </span>
          ))}
        </div>
        <p className="run-note">
          Observed activity does not verify the human holding the token. Identity labels and GitLab
          mappings do not grant permissions.
        </p>
        {onRevoke && (
          <button disabled={busy || revoked} onClick={() => onRevoke(c.id)}>
            Revoke token
          </button>
        )}
      </div>
    </details>
  );
}
