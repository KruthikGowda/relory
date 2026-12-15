import { expect, test } from 'vitest';
import { projectSharingRoutes } from '../apps/admin/src/project-sharing.js';

const snapshot = {
  projects: [
    { id: 'app' },
    {
      id: 'gateway',
      share_contracts: true,
      share_agent_contracts: false,
      share_reusable_context: false,
    },
    {
      id: 'identity',
      share_contracts: true,
      share_agent_contracts: true,
      share_reusable_context: true,
    },
    { id: 'directory', share_contracts: true },
    { id: 'billing' },
  ],
  dependencies: [
    { consumer_project_id: 'app', provider_project_id: 'gateway' },
    { consumer_project_id: 'gateway', provider_project_id: 'identity' },
    { consumer_project_id: 'identity', provider_project_id: 'directory' },
    { consumer_project_id: 'identity', provider_project_id: 'app' },
    { consumer_project_id: 'billing', provider_project_id: 'app' },
    { consumer_project_id: 'app', provider_project_id: 'missing' },
    { consumer_project_id: 'missing', provider_project_id: 'identity' },
    { consumer_project_id: 'app', provider_project_id: 'gateway' },
  ],
};

test('preview follows only consumer-to-provider directions within the requested hop limit', () => {
  expect(projectSharingRoutes(snapshot, 'app', 1).map(({ project }) => project.id)).toEqual([
    'gateway',
  ]);
  expect(projectSharingRoutes(snapshot, 'app', 2).map(({ path }) => path)).toEqual([
    ['app', 'gateway'],
    ['app', 'gateway', 'identity'],
  ]);
  const result = projectSharingRoutes(snapshot, 'app', 3);
  expect(result.map(({ project }) => project.id)).toEqual(['gateway', 'identity', 'directory']);
  expect(result[0]).toMatchObject({
    relationship: 'direct',
    enabledPolicies: ['API and component contracts'],
    unknownPolicy: false,
  });
  expect(result.slice(1)).toMatchObject([
    { relationship: 'indirect', enabledPolicies: [] },
    { relationship: 'indirect', enabledPolicies: [] },
  ]);
  expect(projectSharingRoutes(snapshot, 'missing', 2)).toEqual([]);
  expect(projectSharingRoutes(snapshot, 'app', 100)).toEqual([]);
});

test('a direct relationship takes precedence over a longer path', () => {
  const result = projectSharingRoutes(
    {
      ...snapshot,
      dependencies: [
        { consumer_project_id: 'app', provider_project_id: 'directory' },
        ...snapshot.dependencies,
      ],
    },
    'app',
    3,
  );
  expect(result.find(({ project }) => project.id === 'directory')).toMatchObject({
    relationship: 'direct',
    path: ['app', 'directory'],
    hops: 1,
    enabledPolicies: ['API and component contracts'],
    unknownPolicy: true,
  });
});
