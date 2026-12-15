export const destinations = [
  { id: 'overview', label: 'Overview', icon: 'dashboard', views: ['overview'] },
  { id: 'projects', label: 'Projects', icon: 'project', views: ['projects'] },
  { id: 'memory', label: 'Context', icon: 'memory', views: ['memory', 'atlas', 'sync'] },
  { id: 'people', label: 'Access', icon: 'users', views: ['people', 'credentials'] },
  { id: 'activity', label: 'Activity', icon: 'activity', views: ['activity', 'runs', 'coverage'] },
  { id: 'system', label: 'System', icon: 'system', views: ['system'] },
] as const;

export type View = (typeof destinations)[number]['views'][number];

export const viewLabels: Record<View, string> = {
  overview: 'Overview',
  projects: 'Projects',
  memory: 'Records',
  atlas: 'Atlas',
  sync: 'Sync',
  people: 'People & agents',
  credentials: 'Credentials',
  activity: 'Events',
  runs: 'Agent runs',
  coverage: 'Coverage & gaps',
  system: 'System',
};

export function readWorkspaceRoute(hash: string): { view: View; project: string } {
  const [path, query] = hash.replace(/^#/, '').split('?', 2);
  const canonical = path === 'context' ? 'memory' : path === 'access' ? 'people' : path;
  const view = canonical && Object.hasOwn(viewLabels, canonical) ? (canonical as View) : 'overview';
  return { view, project: new URLSearchParams(query).get('project') ?? '' };
}

export function workspaceHref(view: View, project = '') {
  return '#' + view + (project ? '?' + new URLSearchParams({ project }) : '');
}
