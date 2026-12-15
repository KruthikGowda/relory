import type { GraphItem } from './graph-model';
import type { Snapshot } from './types';
import { projectName, userName, clientName, credentialState, timeLabel } from './labels';
export function InspectorDetails({ node, data }: { node: GraphItem; data: Snapshot }) {
  const d = node.details;
  const fields: [string, string][] =
    node.kind === 'project'
      ? [
          ['Project', node.title],
          ['Loaded context', node.subtitle],
          ['Source contracts', d.share_contracts ? 'Sharing enabled' : 'Project policy disabled'],
          [
            'Agent contracts',
            d.share_agent_contracts ? 'Sharing enabled' : 'Project policy disabled',
          ],
          [
            'Reusable decisions',
            d.share_reusable_context ? 'Sharing enabled' : 'Project policy disabled',
          ],
        ]
      : node.kind === 'memory'
        ? [
            ['Title', node.title],
            ['Project', projectName(data, node.project)],
            ['Kind', String(d.kind).replaceAll('_', ' ')],
            ['State', String(d.state)],
            ['Audience', String(d.audience)],
            ['Version', String(d.current_version)],
            ...(d.created_by
              ? [['Author', userName(data, String(d.created_by))] as [string, string]]
              : []),
            ...(d.created_at
              ? [['Version created', timeLabel(String(d.created_at))] as [string, string]]
              : []),
          ]
        : (() => {
            const session = data.sessions.find((s) => s.id === d.id);
            if (!session)
              return [['Session', 'No longer available in this snapshot']] as [string, string][];
            const profile = data.users?.find((u) => u.id === d.subject_id);
            return [
              ['Harness', clientName(session.client_family)],
              ['Credential owner', userName(data, session.subject_id)],
              ['Username', profile?.username ?? 'Not supplied'],
              [
                'Identity provider',
                profile?.identity_provider === 'gitlab'
                  ? `GitLab · ${profile.provider_host ?? ''}`
                  : 'Local pilot',
              ],
              ['Provider user ID', profile?.provider_user_id ?? 'Not supplied'],
              ['Project', projectName(data, session.project_id)],
              ['Role', session.role ?? 'Not available'],
              ['Credential', credentialState(session)],
              ['Issued', timeLabel(session.created_at)],
              ['First activity', timeLabel(session.first_seen)],
              ['Last activity', timeLabel(session.last_seen)],
              ['Expires', timeLabel(session.expires_at)],
              ['Authentication', session.oidc ? 'OIDC' : 'Operator-issued bearer'],
              ['Network / device', 'Not collected'],
            ] as [string, string][];
          })();
  return (
    <>
      <dl className="readable-details">
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <details className="technical-details">
        <summary>Technical identifiers & scopes</summary>
        <dl>
          {Object.entries(d)
            .filter(
              ([k]) => k === 'id' || k.endsWith('_id') || k === 'created_by' || k === 'scopes',
            )
            .map(([k, v]) => (
              <div key={k}>
                <dt>{k.replaceAll('_', ' ')}</dt>
                <dd>{Array.isArray(v) ? v.join(', ') : String(v ?? '—')}</dd>
              </div>
            ))}
        </dl>
      </details>
    </>
  );
}
