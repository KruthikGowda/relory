import { TokenTree } from './TokenTree';
import { Icon } from './Icons';
import { workspaceHref } from './workspace-route';
import type { CredentialMetadata } from './types';
import { useEffect, useRef, useState } from 'react';
import type { Snapshot } from './types';
import { projectName, userName } from './labels';
type AccessRequest = {
  id: string;
  username: string;
  display_name?: string;
  pairing_code: string;
  expires_at: string;
  team_id?: string;
  state: 'pending' | 'approved' | 'claimed' | 'denied';
};
export default function Credentials({
  data,
  project,
  onChanged,
}: {
  data: Snapshot;
  project: string;
  onChanged: () => void;
}) {
  const [rows, setRows] = useState<CredentialMetadata[]>([]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [secret, setSecret] = useState<Record<string, unknown> | null>(null),
    [invite, setInvite] = useState<{ setup_command: string; expires_at: string } | null>(null),
    [enrollmentAvailable, setEnrollmentAvailable] = useState(false),
    [requests, setRequests] = useState<AccessRequest[]>([]),
    [teams, setTeams] = useState<{ id: string; label: string }[]>([]),
    [teamId, setTeamId] = useState(''),
    [setupCommand, setExamplepCommand] = useState(''),
    [review, setReview] = useState<AccessRequest | null>(null),
    [pairingCode, setPairingCode] = useState(''),
    [name, setName] = useState(''),
    [person, setPerson] = useState('new'),
    [username, setUsername] = useState(''),
    [displayName, setDisplayName] = useState(''),
    [role, setRole] = useState('contributor'),
    [days, setDays] = useState(30),
    [notice, setNotice] = useState(''),
    [scope, setScope] = useState<'' | 'selected' | 'organization'>('selected'),
    [organizationConfirmed, setOrganizationConfirmed] = useState(false),
    [selectedProjects, setSelectedProjects] = useState<string[]>(project ? [project] : []),
    [endpoint, setEndpoint] = useState(''),
    [loading, setLoading] = useState(true);
  const formTitle = useRef<HTMLHeadingElement>(null);
  const secretTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => formTitle.current?.focus(), []);
  useEffect(() => {
    if (secret) secretTitle.current?.focus();
  }, [secret]);
  const personMemberships = data.memberships?.filter((m) => m.subject_id === person) ?? [];
  const validSelection =
    person === 'new'
      ? (scope === 'organization' && (!review || organizationConfirmed)) ||
        (scope === 'selected' &&
          selectedProjects.length > 0 &&
          selectedProjects.every((id) => data.projects.some((project) => project.id === id)))
      : personMemberships.length > 0 &&
        !!data.users?.some((user) => user.id === person && !user.disabled);
  const loadRequests = async () => {
    const response = await fetch('/admin/access-requests', { cache: 'no-store' });
    if (!response.ok) return;
    const result = await response.json();
    setExamplepCommand(result.setup_command);
    setRequests(result.requests);
    setTeams(result.teams ?? []);
  };
  const load = async () => {
    setLoading(true);
    try {
      const r = await fetch('/admin/credentials', { cache: 'no-store' });
      if (!r.ok)
        throw Error(
          r.status === 503
            ? 'Credential controls are not configured on this host.'
            : 'Could not load credentials.',
        );
      const result = await r.json();
      setRows(result.credentials ?? []);
      setEndpoint(result.mcp_url ?? '');
      setEnrollmentAvailable(result.enrollment_available === true);
      setError('');
    } catch (e) {
      setEndpoint('');
      setError(e instanceof Error ? e.message : 'Could not load credentials.');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
    void loadRequests().catch(() => undefined);
  }, []);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!endpoint || !validSelection || busy || secret || invite) return;
    const oneCommand = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'invite';
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const credential = {
        name,
        ...(person === 'new'
          ? {
              username,
              ...(displayName.trim() ? { display_name: displayName.trim() } : {}),
              ...(scope === 'selected' ? { project_ids: selectedProjects } : {}),
            }
          : { subject_id: person }),
        role,
        days,
      };
      const r = await fetch(
        review ? '/admin/access-requests' : oneCommand ? '/admin/enrollment' : '/admin/credentials',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            review
              ? {
                  id: review.id,
                  pairing_code: pairingCode.trim().toUpperCase(),
                  credential,
                  team_id: teamId || null,
                  ...(person === 'new' && scope === 'organization' && organizationConfirmed
                    ? { organization_scope_confirmed: true }
                    : {}),
                }
              : credential,
          ),
        },
      );
      if (!r.ok) {
        const code = (await r.json()).code;
        throw Error(
          code === 'TEAM_UNAVAILABLE'
            ? 'That team is unavailable. Refresh the requests and choose another team.'
            : code === 'IDENTITY_ALREADY_EXISTS'
              ? 'This username already exists. Select its existing person instead.'
              : code === 'FORBIDDEN'
                ? 'The selected person or projects are no longer eligible. Refresh and check project access.'
                : code === 'INVALID_INPUT'
                  ? 'Check the credential name, username, project selection and expiry.'
                  : 'Credential creation could not be confirmed. Refresh the list before retrying.',
        );
      }
      if (review) {
        setReview(null);
        setScope('selected');
        setOrganizationConfirmed(false);
        setSelectedProjects([]);
        setPairingCode('');
        const approvedTeam = teams.find((team) => team.id === teamId);
        setNotice(
          approvedTeam
            ? `Access approved. The teammate will join ${approvedTeam.label} when they complete setup.`
            : 'Access approved. The teammate’s setup command can retrieve it automatically.',
        );
        await loadRequests();
        return;
      }
      if (oneCommand) {
        setInvite(await r.json());
        setNotice('Invite created. Access becomes active when your teammate redeems it.');
        return;
      }
      setSecret(await r.json());
      setName('');
      setUsername('');
      onChanged();
      setNotice('Credential created. Save it now; its secret is shown only once.');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Creation failed.');
    } finally {
      setBusy(false);
    }
  };
  const decline = async (request: AccessRequest) => {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/admin/access-requests', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: request.id,
          pairing_code: request.pairing_code,
          credential: null,
        }),
      });
      if (!response.ok) throw Error('Could not decline this request.');
      if (review?.id === request.id) setReview(null);
      await loadRequests();
    } catch {
      setError('Could not confirm this decision. Refresh access requests.');
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (id: string) => {
    if (!window.confirm('Revoke this credential? Its sessions will lose access immediately.'))
      return;
    setBusy(true);
    setNotice('');
    try {
      const r = await fetch(`/admin/credentials/${id}/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!r.ok) throw Error();
      if (secret?.credential_id === id) setSecret(null);
      setNotice('Credential revoked. Existing project sessions are now denied.');
      onChanged();
      await load();
    } catch {
      setError('Revocation could not be confirmed.');
    } finally {
      setBusy(false);
    }
  };
  const download = () => {
    if (!secret) return;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(secret, null, 2) + '\n'], { type: 'application/json' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = 'relory-credential.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const members = new Set(
    data.memberships?.filter((m) => m.project_id === project).map((m) => m.subject_id),
  );
  const filtered = rows.filter((r) => !project || members.has(r.subject_id));
  const setupAvailable = endpoint.startsWith('https://') && endpoint.endsWith('/mcp');
  const setup = (harness: 'claude' | 'codex') => {
    const origin = new URL(endpoint).origin;
    const instructions =
      harness === 'claude'
        ? [
            `claude plugin marketplace add ${origin}/plugins/marketplace.json --scope user`,
            'claude plugin install relory@relory-team --scope user',
            'In Claude Code, open /plugin configure relory@relory-team and enter the MCP URL and your own token.',
          ]
        : [
            `codex plugin marketplace add ${origin}/plugins/relory-native-0.1.8.git`,
            'codex plugin add relory@relory-team-native',
            'node "${CODEX_HOME:-$HOME/.codex}/plugins/cache/relory-team-native/relory/0.1.8/scripts/setup.mjs"',
            'Enter the MCP URL and your own token in the setup form. Restart Codex, then review and trust the three Relory hooks in Settings → Hooks or /hooks.',
          ];
    return [
      'Relory pilot setup for ' + (harness === 'claude' ? 'Claude Code' : 'Codex'),
      'Use Node 22 or newer and your personal Relory credential from the operator.',
      ...instructions,
      `MCP URL ${endpoint}`,
      'Open a fresh chat in an authorized project and ask “List my Relory projects.” The operator can refresh People & agents and expand your credential to check the first observed harness.',
    ].join('\n');
  };
  const copy = async (value: string, message: string, failure: string) => {
    setNotice('');
    try {
      await navigator.clipboard.writeText(value);
      setNotice(message);
    } catch {
      setNotice(failure);
    }
  };
  return (
    <section className="credential-control">
      {error && (
        <p className="run-note" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="run-note">
          {notice}
        </p>
      )}
      {setupCommand && (
        <section className="table-panel credential-secret" aria-labelledby="access-requests-title">
          <h2 id="access-requests-title">Teammate access requests</h2>
          <div className="credential-actions">
            <button
              onClick={() =>
                void copy(
                  setupCommand,
                  'Reusable setup command copied.',
                  'Could not copy the setup command.',
                )
              }
            >
              <Icon name="copy" size={16} /> Copy setup command
            </button>
            <button
              className="secondary"
              onClick={() =>
                void loadRequests().catch(() => setError('Could not refresh access requests.'))
              }
            >
              <Icon name="refresh" size={16} /> Refresh requests
            </button>
          </div>
          <p>Confirm the teammate’s identity and verification code before approving a request.</p>
          {requests.length === 0 && <p>No recent access requests.</p>}
          {requests.map((request) => (
            <div key={request.id} className="credential-actions">
              <strong>{request.display_name || request.username}</strong>
              {request.display_name && <small>@{request.username}</small>}
              <span>
                {request.state} · {request.pairing_code}
              </span>
              {['pending', 'approved'].includes(request.state) && (
                <>
                  <button
                    disabled={busy || !!secret || !!invite}
                    onClick={() => {
                      setReview(request);
                      setTeamId(request.team_id ?? '');
                      setPairingCode('');
                      setName('Relory managed setup');
                      setUsername(request.username);
                      setDisplayName(request.display_name ?? '');
                      setPerson(
                        data.users?.find((u) => u.username === request.username)?.id ?? 'new',
                      );
                      setRole('contributor');
                      setScope('');
                      setOrganizationConfirmed(false);
                      setSelectedProjects([]);
                      formTitle.current?.focus();
                    }}
                  >
                    Review access
                  </button>
                  <button
                    className="danger-button"
                    disabled={busy}
                    onClick={() => void decline(request)}
                  >
                    Decline
                  </button>
                </>
              )}
            </div>
          ))}
        </section>
      )}
      <form className="credential-form table-panel" onSubmit={submit}>
        <h2 id="credential-form-title" ref={formTitle} tabIndex={-1}>
          {review ? `Review ${review.username}’s access` : 'Onboard a teammate'}
        </h2>
        <fieldset
          aria-labelledby="credential-form-title"
          disabled={loading || !endpoint || busy || Boolean(secret)}
        >
          <div className="credential-fields">
            <label>
              Token name
              <input
                required
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Work laptop"
              />
            </label>
            <label htmlFor="credential-person">
              <span id="credential-person-label">Person</span>
              <select
                id="credential-person"
                aria-labelledby="credential-person-label"
                value={person}
                disabled={!!review}
                onChange={(e) => {
                  setPerson(e.target.value);
                  setOrganizationConfirmed(false);
                  setScope('selected');
                }}
              >
                <option value="new">New teammate</option>
                {data.users
                  ?.filter((u) => !u.disabled)
                  .map((u) => (
                    <option value={u.id} key={u.id}>
                      {userName(data, u.id)}
                    </option>
                  ))}
              </select>
            </label>
            {person === 'new' && (
              <label>
                Display name
                <input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  maxLength={80}
                  autoComplete="name"
                  placeholder="e.g. Robin Wakhare"
                />
              </label>
            )}
            {person === 'new' && (
              <label className="credential-username">
                Username (no email)
                <input
                  required
                  maxLength={120}
                  pattern={String.raw`[A-Za-z0-9_][A-Za-z0-9_.\-]*`}
                  value={username}
                  readOnly={!!review}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="gitlab.username"
                />
              </label>
            )}
            {review && (
              <label>
                Team (optional)
                <select
                  aria-describedby="credential-team-help"
                  value={teamId}
                  onChange={(event) => setTeamId(event.target.value)}
                >
                  <option value="">No team</option>
                  {teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.label}
                    </option>
                  ))}
                </select>
                <span className="credential-field-help" id="credential-team-help">
                  Applied when setup completes. Choose project access separately.
                </span>
              </label>
            )}
            <label>
              <span id="credential-role-label">Credential role</span>
              <select
                value={role}
                onChange={(e) => setRole(e.target.value)}
                aria-labelledby="credential-role-label"
                aria-describedby="credential-role-help"
              >
                <option value="contributor">Contributor</option>
                <option value="maintainer">Maintainer</option>
              </select>
              <span className="credential-field-help" id="credential-role-help">
                {role === 'maintainer'
                  ? 'Read, publish, coordinate and review context.'
                  : 'Read, publish and coordinate work.'}
              </span>
            </label>
            <label>
              <span id="credential-expiry-label">Expires in days</span>
              <input
                aria-labelledby="credential-expiry-label"
                aria-describedby="credential-expiry-help"
                required
                type="number"
                min={1}
                max={30}
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
              />
              <span className="credential-field-help" id="credential-expiry-help">
                Choose 1–30 days.
              </span>
            </label>
          </div>
          {person === 'new' ? (
            <div className="credential-scope">
              <label>
                <span id="credential-scope-label">Project access</span>
                <select
                  aria-labelledby="credential-scope-label"
                  value={scope}
                  onChange={(e) => {
                    setScope(
                      e.target.value === 'selected'
                        ? 'selected'
                        : e.target.value === 'organization'
                          ? 'organization'
                          : '',
                    );
                    setOrganizationConfirmed(false);
                  }}
                >
                  {review && <option value="">Choose project access</option>}
                  <option value="selected">Selected projects</option>
                  <option value="organization">All current and future projects</option>
                </select>
              </label>
              {review && scope === 'organization' && (
                <label>
                  <input
                    type="checkbox"
                    checked={organizationConfirmed}
                    onChange={(event) => setOrganizationConfirmed(event.target.checked)}
                  />
                  I confirm access to all current and future projects
                </label>
              )}
              {scope === 'selected' && (
                <fieldset className="credential-projects">
                  <legend>Choose up to 12 projects</legend>
                  {data.projects.map((p) => (
                    <label key={p.id}>
                      <input
                        type="checkbox"
                        checked={selectedProjects.includes(p.id)}
                        disabled={
                          selectedProjects.length === 12 && !selectedProjects.includes(p.id)
                        }
                        onChange={(event) =>
                          setSelectedProjects(
                            event.target.checked
                              ? [...selectedProjects, p.id]
                              : selectedProjects.filter((id) => id !== p.id),
                          )
                        }
                      />
                      {projectName(data, p.id)}
                    </label>
                  ))}
                  {!data.projects.length && <p>No projects are available in the snapshot.</p>}
                </fieldset>
              )}
            </div>
          ) : (
            <div className="credential-scope">
              <strong>Existing project access</strong>
              <p>
                {personMemberships.length
                  ? personMemberships
                      .map((m) => projectName(data, m.project_id) + ' (' + m.role + ')')
                      .join(', ')
                  : 'No existing project memberships were loaded for this person.'}
              </p>
            </div>
          )}
          <div className="credential-form-footer">
            <p className="run-note">
              {person !== 'new'
                ? 'Existing memberships and roles are preserved.'
                : scope === 'organization'
                  ? 'This grants access to every current project and enrolls the person into future projects.'
                  : 'Selected projects only.'}
            </p>
            {review && (
              <label>
                Verification code from your teammate
                <input
                  required
                  value={pairingCode}
                  onChange={(e) => setPairingCode(e.target.value)}
                  maxLength={10}
                />
              </label>
            )}
            {review && (
              <button
                className="secondary"
                type="button"
                onClick={() => {
                  setReview(null);
                  setScope('selected');
                  setOrganizationConfirmed(false);
                  setSelectedProjects([]);
                  setPairingCode('');
                }}
              >
                Cancel review
              </button>
            )}
            {enrollmentAvailable && !review && (
              <button
                type="submit"
                value="invite"
                disabled={!validSelection || !!invite || !!secret}
              >
                Create setup command
              </button>
            )}
            <button
              type="submit"
              disabled={
                !validSelection ||
                !!invite ||
                !!secret ||
                (!!review && pairingCode.trim().toUpperCase() !== review.pairing_code)
              }
            >
              {busy ? 'Working…' : review ? 'Approve access' : 'Create credential'}
            </button>
          </div>
        </fieldset>
      </form>
      {loading && <p role="status">Loading credential controls…</p>}
      {invite && (
        <div className="table-panel credential-secret">
          <h2>Teammate setup command</h2>
          <p>
            Share privately. Anyone with the command can redeem it once before{' '}
            {new Date(invite.expires_at).toLocaleTimeString()}.
          </p>
          <label>
            macOS Terminal command
            <input readOnly value={invite.setup_command} />
          </label>
          <div className="credential-actions">
            <button
              onClick={() =>
                void copy(
                  invite.setup_command,
                  'Examplep command copied.',
                  'Copy the command from the field above.',
                )
              }
            >
              Copy setup command
            </button>
            <button onClick={() => setInvite(null)}>Close</button>
          </div>
        </div>
      )}
      {secret && (
        <div className="table-panel credential-secret">
          <h2 ref={secretTitle} tabIndex={-1}>
            Save this credential once
          </h2>
          <p>
            The database stores only its hash. Closing this panel removes the secret from this view.
          </p>
          <label>
            MCP URL
            <input readOnly value={String(secret.mcp_url)} />
          </label>
          <label>
            Bearer token
            <input readOnly type="password" value={String(secret.token)} />
          </label>
          <div className="credential-actions">
            <button
              onClick={() =>
                void copy(
                  String(secret.mcp_url),
                  'MCP URL copied.',
                  'Clipboard unavailable. Copy the URL field directly.',
                )
              }
            >
              <Icon name="copy" size={16} /> Copy MCP URL
            </button>
            <button
              onClick={() =>
                void copy(
                  String(secret.token),
                  'Token copied. Share it through your private channel.',
                  'Clipboard unavailable. Download the credential instead.',
                )
              }
            >
              <Icon name="copy" size={16} /> Copy token
            </button>
            <button className="secondary" onClick={download}>
              <Icon name="download" size={16} /> Download credential JSON
            </button>
            <button
              onClick={() => {
                setSecret(null);
                formTitle.current?.focus();
              }}
            >
              Close secret
            </button>
          </div>
          <p className="run-note">Share the token through a private channel.</p>
        </div>
      )}
      <div className="table-panel credential-secret">
        <h2>Connect Claude Code or Codex</h2>
        {setupAvailable ? (
          <div className="credential-setup">
            {(['claude', 'codex'] as const).map((harness) => {
              const label = harness === 'claude' ? 'Claude Code' : 'Codex';
              return (
                <details key={harness}>
                  <summary>
                    <Icon name="chevron" size={16} /> {label} setup
                  </summary>
                  <pre>{setup(harness)}</pre>
                  <button
                    onClick={() =>
                      void copy(
                        setup(harness),
                        label + ' setup copied.',
                        'Clipboard unavailable. Select and copy the displayed instructions.',
                      )
                    }
                  >
                    <Icon name="copy" size={16} /> Copy {label} setup
                  </button>
                </details>
              );
            })}
          </div>
        ) : endpoint ? (
          <p>
            Configure the harness’s native HTTP MCP connection with {endpoint} and the personal
            bearer token. The pilot plugins support the pilot endpoint.
          </p>
        ) : null}
        <p>Share these instructions separately from the token.</p>
        <a className="onboarding-link" href={workspaceHref('people', project)}>
          Check first connection in People &amp; agents <Icon name="arrow" size={16} />
        </a>
      </div>
      <div className="credential-list">
        <div className="section-heading">
          <h2>Named credentials</h2>
          <button className="secondary" onClick={() => void load()} disabled={busy || loading}>
            <Icon name="refresh" size={16} /> Refresh credentials
          </button>
        </div>
        {filtered.map((c) => (
          <TokenTree
            key={c.id}
            credential={c}
            data={data}
            busy={busy}
            onRevoke={(id) => void revoke(id)}
          />
        ))}
      </div>
      {!filtered.length && !error && !loading && (
        <p className="empty">No organization credentials in this scope yet.</p>
      )}
    </section>
  );
}
