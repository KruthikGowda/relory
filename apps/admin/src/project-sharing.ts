import type { Snapshot } from './types.js';

type Topology = Pick<Snapshot, 'projects' | 'dependencies'>;
type Project = Topology['projects'][number];

export interface ProjectSharingRoute {
  project: Project;
  hops: number;
  path: string[];
  relationship: 'direct' | 'indirect';
  enabledPolicies: string[];
  unknownPolicy: boolean;
}

const sharingPolicies = [
  ['share_contracts', 'API and component contracts'],
  ['share_agent_contracts', 'Reusable agent contracts'],
  ['share_reusable_context', 'Reusable decisions and conventions'],
] as const;

/** Operator topology preview. Actual record access is evaluated on each server read. */
export function projectSharingRoutes(
  snapshot: Topology,
  origin: string,
  maxHops: number,
): ProjectSharingRoute[] {
  const projects = new Map(snapshot.projects.map((project) => [project.id, project]));
  if (!projects.has(origin) || !Number.isInteger(maxHops) || maxHops < 1 || maxHops > 3) return [];

  const adjacency = new Map<string, Set<string>>();
  for (const {
    consumer_project_id: consumer,
    provider_project_id: provider,
  } of snapshot.dependencies) {
    if (!projects.has(consumer) || !projects.has(provider) || consumer === provider) continue;
    const neighbors = adjacency.get(consumer) ?? new Set<string>();
    neighbors.add(provider);
    adjacency.set(consumer, neighbors);
  }

  const visited = new Set([origin]);
  const queue = [[origin]];
  const routes: ProjectSharingRoute[] = [];
  for (const path of queue) {
    if (path.length > maxHops) continue;
    for (const id of [...(adjacency.get(path.at(-1)!) ?? [])].sort()) {
      if (visited.has(id)) continue;
      visited.add(id);
      const project = projects.get(id)!;
      const next = [...path, id];
      const direct = path.length === 1;
      queue.push(next);
      routes.push({
        project,
        hops: path.length,
        path: next,
        relationship: direct ? 'direct' : 'indirect',
        enabledPolicies: direct
          ? sharingPolicies.filter(([key]) => project[key] === true).map(([, label]) => label)
          : [],
        unknownPolicy: direct && sharingPolicies.some(([key]) => project[key] === undefined),
      });
    }
  }
  return routes;
}
