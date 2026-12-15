import type { CredentialMetadata, Snapshot } from './types';
import { userName } from './labels';
import { Icon } from './Icons';
import './token-tree.css';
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
  const renewalTime = c.renew_until ? Date.parse(c.renew_until) : NaN;
  const renewalOpen = Number.isFinite(renewalTime) && renewalTime > Date.now();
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
        <p className="credential-renewal">
          {Number.isFinite(renewalTime)
            ? `${renewalOpen ? 'Renewal authorized until' : 'Renewal window ended'} ${new Date(renewalTime).toLocaleString()}.`
            : c.renew_until === null
              ? 'No automatic renewal authorized.'
              : 'Renewal authorization unavailable in this snapshot.'}
          {renewalOpen && !revoked && !expired && !disabled && (
            <> Eligible managed Macs may rotate within 7 days before expiry.</>
          )}
        </p>
        {(expired || revoked) && (
          <p className="credential-recovery">
            To reconnect, have the teammate submit a new setup request and approve it against their
            existing profile.
          </p>
        )}
        {c.connections.map((h) => (
          <details key={h.client_family} className="harness-child">
            <summary>
              <span className="harness-identity">
                <Icon name="bot" size={18} />
                <span>
                  <b>{family(h.client_family)}</b>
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
        {onRevoke && (
          <button
            className="danger-button"
            disabled={busy || revoked}
            onClick={() => onRevoke(c.id)}
          >
            <Icon name="revoke" size={16} />
            Revoke token
          </button>
        )}
      </div>
    </details>
  );
}
