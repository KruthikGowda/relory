import type { GraphItem, GraphLink } from './graph-model.js';

export type AtlasNode = GraphItem & {
  x: number;
  y: number;
  z: number;
  fx: number;
  fy: number;
  fz: number;
};
export function atlasLayout(items: GraphItem[], links: GraphLink[]) {
  const projects = [...new Set(items.map((n) => n.project))];
  const radius = projects.length === 1 ? 0 : Math.max(160, projects.length * 42);
  const centers = new Map(
    projects.map((p, i) => {
      const a = (i / projects.length) * Math.PI * 2;
      return [
        p,
        {
          x: Math.cos(a) * radius,
          y: Math.sin(a * 2) * Math.min(90, radius * 0.24),
          z: Math.sin(a) * radius,
        },
      ];
    }),
  );
  const nodes: AtlasNode[] = items.map((n) => {
    const center = centers.get(n.project)!;
    const members = items.filter((m) => m.project === n.project && m.kind !== 'project');
    const i = members.findIndex((m) => m.id === n.id);
    const a = i * 2.399963229728653;
    const y = n.kind === 'project' ? 0 : 1 - (2 * (i + 0.5)) / Math.max(members.length, 1);
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const radius = n.kind === 'session' ? 86 : 62;
    const x = center.x + (n.kind === 'project' ? 0 : Math.cos(a) * r * radius);
    const z = center.z + (n.kind === 'project' ? 0 : Math.sin(a) * r * radius);
    const py = center.y + y * radius;
    return { ...n, x, y: py, z, fx: x, fy: py, fz: z };
  });
  return { nodes, links: links.map((l) => ({ ...l })) };
}
