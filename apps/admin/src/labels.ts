import type { Snapshot } from './types.js';
export const projectName = (data: Snapshot, id: string) =>
  data.projects.find((p) => p.id === id)?.name || 'Unnamed project';
export const userName = (data: Snapshot, id: string) => {
  const profile = data.users?.find((u) => u.id === id);
  if (profile?.display_name) return profile.display_name;
  if (profile?.username) return profile.username;
  const role =
    data.memberships?.find((m) => m.subject_id === id && m.role === 'maintainer')?.role ??
    data.memberships?.find((m) => m.subject_id === id)?.role;
  const index = (data.users ?? []).findIndex((u) => u.id === id);
  return `${role === 'maintainer' ? 'Maintainer' : role === 'contributor' ? 'Contributor' : role === 'reader' ? 'Reader' : 'Unmapped teammate'}${index >= 0 ? ` ${index + 1}` : ''}`;
};
export const clientName = (client: string | null) =>
  client === 'claude'
    ? 'Claude Code'
    : client === 'codex'
      ? 'Codex'
      : client === 'pi'
        ? 'Pi'
        : client === 'gemini'
          ? 'Gemini CLI'
          : client === 'opencode'
            ? 'OpenCode'
            : client === 'other'
              ? 'Other client'
              : 'Unknown client';
export const credentialState = (session: Snapshot['sessions'][number], now = Date.now()) =>
  session.revoked_at
    ? 'Revoked'
    : new Date(session.expires_at).getTime() <= now
      ? 'Expired'
      : 'Valid';
export const timeLabel = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleString() : 'Not observed';

const byteFormat = new Intl.NumberFormat('en', {
  style: 'unit',
  unit: 'byte',
  unitDisplay: 'narrow',
  notation: 'compact',
  maximumFractionDigits: 1,
});
export const formatBytes = (value: number | string) => byteFormat.format(Number(value));
