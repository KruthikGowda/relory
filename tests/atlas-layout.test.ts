import { expect, test } from 'vitest';
import { atlasLayout } from '../apps/admin/src/atlas-layout.js';
import type { GraphItem } from '../apps/admin/src/graph-model.js';

test('3D project clusters stay separate at the collector project cap, with finite fixed positions', () => {
  const items: GraphItem[] = Array.from({ length: 100 }, (_, i) => ({
    id: `project:${i}`,
    kind: 'project',
    project: String(i),
    title: `Project ${i}`,
    subtitle: '',
    details: {},
  }));
  const graph = atlasLayout(items, []);
  for (const node of graph.nodes) {
    expect([node.x, node.y, node.z, node.fx, node.fy, node.fz].every(Number.isFinite)).toBe(true);
  }
  for (let i = 0; i < graph.nodes.length; i++)
    for (let j = i + 1; j < graph.nodes.length; j++) {
      const a = graph.nodes[i]!,
        b = graph.nodes[j]!;
      expect(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)).toBeGreaterThan(184);
    }
  expect(atlasLayout(items, [])).toEqual(graph);
});

test('a scoped project is centered and renderer mutations cannot corrupt the source graph', () => {
  const items: GraphItem[] = [
    {
      id: 'project:a',
      kind: 'project',
      project: 'a',
      title: 'Work Hub',
      subtitle: '',
      details: {},
    },
    { id: 'memory:a', kind: 'memory', project: 'a', title: 'Interface', subtitle: '', details: {} },
  ];
  const links = [
    { id: 'edge', source: 'project:a', target: 'memory:a', kind: 'binding' as const, count: 1 },
  ];
  const graph = atlasLayout(items, links);
  expect(graph.nodes[0]).toMatchObject({ x: 0, y: 0, z: 0 });
  graph.nodes[0]!.x = 999;
  graph.links[0]!.source = 'changed';
  expect(items[0]).not.toHaveProperty('x');
  expect(links[0]!.source).toBe('project:a');
  expect(atlasLayout([], [])).toEqual({ nodes: [], links: [] });
});
