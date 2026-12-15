import { TokenTree } from './TokenTree';
import { Icon } from './Icons';
import { workspaceHref } from './workspace-route';
import type { CredentialMetadata } from './types';
import { useEffect, useRef, useState } from 'react';
import type { Snapshot } from './types';
import { projectName, timeLabel, userName } from './labels';
import './onboarding.css';
type AccessRequest = {
  id: string;
  username: string;
  display_name?: string;
  pairing_code: string;
  expires_at: string;
  team_id?: string;
  approval_needs_repair?: boolean;
  existing_profile?: {
    id: string;
    display_name: string;
    username: string;
    disabled: boolean;
    include_future_projects: boolean;
    memberships: { project_id: string; project_name: string; role: string }[];
    memberships_truncated: boolean;
  };
  state: 'pending' | 'approved' | 'claimed' | 'denied';
};
const requestLabels = {
  pending: 'Needs review',
  approved: 'Waiting for setup',
  claimed: 'Setup claimed',
  denied: 'Declined',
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
    [setupCommand, setSetupCommand] = useState(''),
    [requestError, setRequestError] = useState(''),
    [requestLoading, setRequestLoading] = useState(true),
    [manualOpen, setManualOpen] = useState(false),
    [review, setReview] = useState<AccessRequest | null>(null),
    [pairingCode, setPairingCode] = useState(''),
    [name, setName] = useState(''),
    [person, setPerson] = useState('new'),
    [username, setUsername] = useState(''),
    [displayName, setDisplayName] = useState(''),
    [role, setRole] = useState('contributor'),
    [days, setDays] = useState(30),
    [autoRenew, setAutoRenew] = useState(true),
    [notice, setNotice] = useState(''),
    [scope, setScope] = useState<'' | 'selected' | 'organization'>('selected'),
    [organizationConfirmed, setOrganizationConfirmed] = useState(false),
    [projectFilter, setProjectFilter] = useState(''),
    [selectedProjects, setSelectedProjects] = useState<string[]>(project ? [project] : []),
    [endpoint, setEndpoint] = useState(''),
    [loading, setLoading] = useState(true);
  const formTitle = useRef<HTMLHeadingElement>(null);
  const secretTitle = useRef<HTMLHeadingElement>(null);
  const queueTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (review || manualOpen) formTitle.current?.focus();
  }, [review, manualOpen]);
  useEffect(() => {
    if (secret) secretTitle.current?.focus();
  }, [secret]);
  const knownUsername = (value: string) =>
    data.users?.find(
      (user) =>
        (user.identity_provider ?? 'local') === 'local' &&
        user.username?.toLowerCase() === value.trim().toLowerCase(),
    );
  const liveMatch = review?.existing_profile;
  const existingProfile = liveMatch?.id === person ? liveMatch : undefined;
  const snapshotPerson = data.users?.find((user) => user.id === person);
  const personMemberships =
    existingProfile?.memberships ??
    (data.memberships ?? [])
      .filter((membership) => membership.subject_id === person)
      .map((membership) => ({
        ...membership,
        project_name: projectName(data, membership.project_id),
      }));
  const usernameTaken = Boolean(knownUsername(username) || (review && liveMatch));
  const remaining = requests.filter(
    (request) => request.state === 'pending' || request.approval_needs_repair,
  );
  const filter = data.projects.length > 6 ? projectFilter.trim().toLowerCase() : '';
  const projectOptions = filter
    ? data.projects.filter((item) => projectName(data, item.id).toLowerCase().includes(filter))
    : data.projects;
  const validSelection =
    person === 'new'
      ? !usernameTaken &&
        ((scope === 'organization' && (!review || organizationConfirmed)) ||
          (scope === 'selected' &&
            selectedProjects.length > 0 &&
            selectedProjects.every((id) => data.projects.some((project) => project.id === id))))
      : personMemberships.length > 0 &&
        (existingProfile
          ? !existingProfile.disabled
          : Boolean(snapshotPerson && !snapshotPerson.disabled));
  const loadRequests = async () => {
    setRequestLoading(true);
    setRequestError('');
    try {
      const response = await fetch('/admin/access-requests', { cache: 'no-store' });
      if (!response.ok)
        throw Error(
          response.status === 404
            ? 'Self-service setup is unavailable on this host.'
            : 'Could not load live access requests.',
        );
      const result = await response.json();
      setSetupCommand(result.setup_command ?? '');
      setRequests(result.requests);
      setTeams(result.teams ?? []);
    } catch (error) {
      setRequestError(
        error instanceof Error ? error.message : 'Could not load live access requests.',
      );
    } finally {
      setRequestLoading(false);
    }
  };
  const closeReview = () => {
    setReview(null);
    setScope('selected');
    setOrganizationConfirmed(false);
    setSelectedProjects(project ? [project] : []);
    setPairingCode('');
    setTeamId('');
    queueTitle.current?.focus();
  };
  const openReview = (request: AccessRequest) => {
    setError('');
    setNotice('');
    setManualOpen(false);
    setReview(request);
    setDays(30);
    setAutoRenew(true);
    setTeamId(request.team_id ?? '');
    setPairingCode('');
    setName('Relory managed setup');
    setUsername(request.username);
    setDisplayName(request.display_name ?? '');
    setPerson(request.existing_profile?.id ?? knownUsername(request.username)?.id ?? 'new');
    setRole('contributor');
    setScope('');
    setOrganizationConfirmed(false);
    setSelectedProjects([]);
    setProjectFilter('');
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
    void loadRequests();
  }, []);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!endpoint || !validSelection || busy || secret || invite) return;
    if (
      review &&
      (pairingCode.trim().toUpperCase() !== review.pairing_code ||
        (person !== 'new' &&
          person !== (review.existing_profile?.id ?? knownUsername(review.username)?.id)))
    )
      return;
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
                  ...(days === 30 && autoRenew ? { auto_renew: true } : {}),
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
        const approvedTeam = teams.find((team) => team.id === teamId);
        setNotice(
          approvedTeam
            ? `Approved for ${approvedTeam.label}. Ask your teammate to finish setup on their Mac.`
            : 'Approved. Ask your teammate to finish setup on their Mac.',
        );
        closeReview();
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
    if (!window.confirm('Decline this setup request? The teammate will need to submit a new one.'))
      return;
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
      if (review?.id === request.id) closeReview();
      setNotice('Setup request declined.');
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
    if (harness === 'codex')
      return [
        'Use the teammate setup page to connect Codex from your own Mac.',
        `Setup page ${origin}/setup`,
        'When setup completes, restart Codex and open a fresh chat in an authorized project.',
      ].join('\n');
    return [
      'Manual Claude Code setup',
      'Use Node 22 or newer and your personal Relory credential from the operator.',
      `claude plugin marketplace add ${origin}/plugins/marketplace.json --scope user`,
      'claude plugin install relory@relory-team --scope user',
      'In Claude Code, open /plugin configure relory@relory-team and enter the MCP URL and your own token.',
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
      <section className="table-panel access-queue" aria-labelledby="access-requests-title">
        <div className="access-panel-heading">
          <div>
            <h2 id="access-requests-title" ref={queueTitle} tabIndex={-1}>
              Teammate access requests
            </h2>
            <p>
              {remaining.length > 0
                ? `${remaining.length} ${remaining.length === 1 ? 'request needs' : 'requests need'} review.`
                : 'Review teammate requests for this organization.'}
            </p>
          </div>
          <button
            className="secondary"
            disabled={requestLoading}
            onClick={() => void loadRequests()}
          >
            <Icon name="refresh" size={16} /> {requestLoading ? 'Refreshing…' : 'Refresh requests'}
          </button>
        </div>
        {setupCommand && (
          <div className="access-setup-actions">
            <a
              href={new URL('/setup', setupAvailable ? endpoint : window.location.origin).href}
              target="_blank"
              rel="noreferrer"
            >
              Open teammate setup
            </a>
            <button
              className="secondary"
              onClick={() =>
                void copy(
                  setupCommand,
                  'Setup command copied.',
                  'Could not copy the setup command. Use the setup page.',
                )
              }
            >
              <Icon name="copy" size={16} /> Copy setup command
            </button>
          </div>
        )}
        {requestError && (
          <p className="run-note warning" role="alert">
            {requestError} Try refreshing the requests.
          </p>
        )}
        {requestLoading && !requests.length && <p role="status">Loading requests…</p>}
        {!requestLoading && !requestError && !requests.length && (
          <p>
            No recent access requests. Share the setup page to invite a teammate to request access.
          </p>
        )}
        {requests.length > 0 && (
          <ul className="access-request-list">
            {requests.map((request) => (
              <li className="access-request" key={request.id}>
                <div className="access-request-person">
                  <strong>{request.display_name || request.username}</strong>
                  <span>
                    @{request.username}
                    {request.existing_profile ? ' · Existing profile' : ''}
                  </span>
                  {request.approval_needs_repair && (
                    <p className="access-request-warning">
                      This approval would create a duplicate profile. Review it to link the existing
                      person.
                    </p>
                  )}
                </div>
                <div className="access-request-status">
                  <span
                    className={`access-state access-state-${request.approval_needs_repair ? 'repair' : request.state}`}
                  >
                    {request.approval_needs_repair
                      ? 'Approval needs repair'
                      : requestLabels[request.state]}
                  </span>
                  <time dateTime={request.expires_at}>
                    Request expires {timeLabel(request.expires_at)}
                  </time>
                </div>
                {(request.state === 'pending' || request.state === 'approved') && (
                  <div className="access-request-actions">
                    <button
                      className={
                        request.state === 'approved' && !request.approval_needs_repair
                          ? 'secondary'
                          : undefined
                      }
                      disabled={busy || !!secret || !!invite || requestLoading || !!requestError}
                      onClick={() => openReview(request)}
                    >
                      {request.approval_needs_repair ? 'Repair approval' : 'Review access'}
                    </button>
                    <button
                      className="secondary"
                      disabled={busy || !!requestError}
                      onClick={() => void decline(request)}
                    >
                      Decline
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {!review && !manualOpen && (
        <div className="access-manual-entry">
          <button
            className="secondary"
            disabled={busy || !endpoint || !!secret || !!invite}
            onClick={() => {
              setName('');
              setUsername('');
              setDisplayName('');
              setPerson('new');
              setRole('contributor');
              setScope('selected');
              setOrganizationConfirmed(false);
              setSelectedProjects(project ? [project] : []);
              setProjectFilter('');
              setManualOpen(true);
            }}
          >
            Issue credential or one-time invite
          </button>
        </div>
      )}
      {(review || manualOpen) && (
        <form className="credential-form table-panel" onSubmit={submit}>
          <h2 id="credential-form-title" ref={formTitle} tabIndex={-1}>
            {review ? `Review ${review.username}’s access` : 'Issue credential or invite'}
          </h2>
          <fieldset
            aria-labelledby="credential-form-title"
            disabled={
              loading || !endpoint || busy || Boolean(secret) || Boolean(review && requestError)
            }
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
                  disabled={!!review}
                  id="credential-person"
                  aria-labelledby="credential-person-label"
                  value={person}
                  onChange={(e) => {
                    setPerson(e.target.value);
                    setProjectFilter('');
                    setOrganizationConfirmed(false);
                    setScope('selected');
                  }}
                >
                  <option value="new" disabled={Boolean(review && usernameTaken)}>
                    Create new profile
                  </option>
                  {liveMatch &&
                    !data.users?.some((user) => user.id === liveMatch.id && !user.disabled) && (
                      <option value={liveMatch.id} disabled={liveMatch.disabled}>
                        {liveMatch.display_name} (@{liveMatch.username})
                      </option>
                    )}
                  {data.users
                    ?.filter((u) => !u.disabled)
                    .map((u) => (
                      <option value={u.id} key={u.id}>
                        {userName(data, u.id)}
                        {u.username ? ` (@${u.username})` : ''}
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
                    placeholder="e.g. Robin Lee"
                  />
                </label>
              )}
              {person === 'new' && (
                <label>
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
              {person === 'new' && usernameTaken && (
                <p role="alert" className="access-request-warning">
                  This username is already in the directory. Choose the existing profile.
                </p>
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
                    ? 'Review is allowed in projects where this person is a maintainer.'
                    : 'Read, publish and coordinate work within the approved project roles.'}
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
                  value={days || ''}
                  onChange={(e) => setDays(Number(e.target.value))}
                />
                <span className="credential-field-help" id="credential-expiry-help">
                  Choose 1–30 days.
                </span>
              </label>
            </div>
            {review && days === 30 && (
              <div className="managed-renewal-option">
                <label>
                  <input
                    type="checkbox"
                    checked={autoRenew}
                    onChange={(event) => setAutoRenew(event.target.checked)}
                    aria-describedby="managed-renewal-help"
                  />
                  <span>Allow automatic renewal on eligible managed Macs</span>
                </label>
                <p id="managed-renewal-help">
                  Eligible managed Macs can rotate credentials within 7 days before expiry, for up
                  to 90 days from claim.
                </p>
              </div>
            )}
            {person === 'new' ? (
              <div className="credential-scope">
                <label>
                  <span id="credential-scope-label">Project access</span>
                  <select
                    aria-labelledby="credential-scope-label"
                    value={scope}
                    onChange={(e) => {
                      setProjectFilter('');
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
                  <label className="organization-confirmation">
                    <input
                      type="checkbox"
                      checked={organizationConfirmed}
                      onChange={(event) => setOrganizationConfirmed(event.target.checked)}
                    />
                    <span>I confirm access to all current and future projects</span>
                  </label>
                )}
                {scope === 'selected' && (
                  <fieldset className="credential-projects">
                    <legend>Choose up to 12 projects</legend>
                    <div className="credential-project-toolbar">
                      {data.projects.length > 6 && (
                        <label>
                          <span className="sr-only">Filter projects by name</span>
                          <input
                            type="search"
                            value={projectFilter}
                            placeholder="Filter projects by name"
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') event.preventDefault();
                            }}
                            onChange={(e) => setProjectFilter(e.target.value)}
                          />
                        </label>
                      )}
                      <span role="status">{selectedProjects.length} of 12 selected</span>
                    </div>
                    {filter && selectedProjects.length > 0 && (
                      <p className="credential-filter-selection">
                        Selected projects include{' '}
                        {selectedProjects.map((id) => projectName(data, id)).join(', ')}.
                      </p>
                    )}
                    <div className="credential-project-options">
                      {projectOptions.map((p) => (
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
                          <span>{projectName(data, p.id)}</span>
                        </label>
                      ))}
                    </div>
                    {data.projects.length > 0 && !projectOptions.length && (
                      <p role="status">
                        No projects match this filter.{' '}
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => setProjectFilter('')}
                        >
                          Clear filter
                        </button>
                      </p>
                    )}
                    {!data.projects.length && <p>No projects are available in the snapshot.</p>}
                  </fieldset>
                )}
              </div>
            ) : (
              <div className="credential-scope">
                <strong>Existing project access</strong>
                {personMemberships.length ? (
                  <ul className="access-memberships">
                    {personMemberships.map((membership) => (
                      <li key={membership.project_id}>
                        <span>{membership.project_name}</span>
                        <strong>{membership.role}</strong>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>No eligible project memberships were found for this person.</p>
                )}
                {existingProfile?.include_future_projects && (
                  <p>This profile is already enrolled in future projects.</p>
                )}
                {existingProfile?.memberships_truncated && (
                  <p>Only the first 100 project memberships are shown.</p>
                )}
              </div>
            )}
            <div className="credential-form-footer">
              <p className="run-note">
                {person !== 'new'
                  ? 'Existing memberships and roles are preserved.'
                  : scope === 'organization'
                    ? 'This grants access to all current projects and automatically includes future projects.'
                    : scope === 'selected'
                      ? selectedProjects.length
                        ? 'Only the selected projects will be included.'
                        : 'Select at least one project to continue.'
                      : 'Choose project access to continue.'}
              </p>
              {review && (
                <label>
                  Verification code from your teammate
                  <input
                    required
                    autoComplete="off"
                    spellCheck={false}
                    autoCapitalize="characters"
                    value={pairingCode}
                    onChange={(e) => setPairingCode(e.target.value)}
                    maxLength={10}
                  />
                </label>
              )}
              <button
                className="secondary"
                type="button"
                onClick={() => {
                  if (review) closeReview();
                  else {
                    setManualOpen(false);
                    queueTitle.current?.focus();
                  }
                }}
              >
                {review ? 'Cancel review' : 'Cancel'}
              </button>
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
      )}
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
                  'Setup command copied.',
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
