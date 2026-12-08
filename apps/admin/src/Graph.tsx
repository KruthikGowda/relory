import { lazy, Suspense, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  Handle,
  Position,
  MarkerType,
  type Node,
  type Edge,
  type NodeProps,
  type ReactFlowInstance,
} from '@xyflow/react';
import dagre from '@dagrejs/dagre';
import { InspectorDetails } from './InspectorDetails';
const Atlas3D = lazy(() => import('./Atlas3D'));
import './explorer.css';
import type { Snapshot } from './types';
import { Icon, type IconName } from './Icons';
import { graphModel, graphForMode, type GraphMode, type GraphItem } from './graph-model';

type ContextNode = Node<GraphItem>;
const glyph: Record<GraphItem['kind'], IconName> = {
  project: 'project',
  memory: 'memory',
  session: 'agent',
};
const modes: { id: GraphMode; title: string; caption: string; icon: IconName }[] = [
  { id: 'atlas', title: '3D atlas', caption: 'Explore the knowledge space', icon: 'orbit' },
  { id: 'spaces', title: 'Project spaces', caption: 'Where context belongs', icon: 'spaces' },
  { id: 'mindmap', title: 'Mind map', caption: 'Project-centered context', icon: 'map' },
  { id: 'dependencies', title: 'Dependencies', caption: 'What relies on what', icon: 'link' },
  { id: 'access', title: 'Agent access', caption: 'Observed record references', icon: 'activity' },
  {
    id: 'matrix',
    title: 'Relationship matrix',
    caption: 'Scan dense dependencies',
    icon: 'matrix',
  },
];
function ContextNodeCard({ data, selected }: NodeProps<ContextNode>) {
  return (
    <div className={`context-node ${data.kind} ${selected ? 'chosen' : ''}`}>
      <Handle type="target" position={Position.Left} />
      <span className="node-glyph">
        <Icon name={glyph[data.kind]} size={18} />
      </span>
      <div>
        <strong title={data.title}>{data.title}</strong>
        <small>{data.subtitle}</small>
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
const nodeTypes = { context: ContextNodeCard };

function layout(view: ReturnType<typeof graphForMode>, mode: GraphMode) {
  const nodes: Node[] = view.items.map((n) => ({
    id: n.id,
    type: 'context',
    position: { x: 0, y: 0 },
    data: n,
    width: 224,
    height: 72,
    ariaLabel: `${n.title}, ${n.subtitle}`,
  }));
  const edges: Edge[] = view.links.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    type: 'smoothstep',
    markerEnd:
      e.kind === 'dependency' ? { type: MarkerType.ArrowClosed, color: '#e7b77a' } : undefined,
    label: e.kind === 'reference' ? `${e.count} ref${e.count === 1 ? '' : 's'}` : undefined,
    style: {
      stroke: e.kind === 'dependency' ? '#e7b77a' : e.kind === 'reference' ? '#b6b5ed' : '#598c7c',
      strokeWidth: e.kind === 'dependency' ? 1.8 : 1.3,
      strokeDasharray: e.kind === 'reference' ? '5 5' : undefined,
    },
    labelStyle: { fill: '#c7c6ea', fontSize: 10 },
    labelBgStyle: { fill: '#1c2b32' },
  }));
  if (mode === 'mindmap') {
    const projects = view.items.filter((n) => n.kind === 'project');
    const cols = Math.max(1, Math.ceil(Math.sqrt(projects.length)));
    const largest = Math.max(
      1,
      ...projects.map((p) => view.items.filter((n) => n.project === p.project).length),
    );
    const radius = Math.max(240, largest * 43);
    const spacing = radius * 2 + 340;
    projects.forEach((p, index) => {
      const cx = (index % cols) * spacing;
      const cy = Math.floor(index / cols) * spacing;
      const members = nodes.filter((n) => n.data.project === p.project && n.id !== p.id);
      nodes.find((n) => n.id === p.id)!.position = { x: cx, y: cy };
      members.forEach((n, i) => {
        const a = (i / Math.max(1, members.length)) * Math.PI * 2;
        n.position = { x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius };
      });
    });
    return { nodes, edges: edges.filter((_, i) => view.links[i].kind !== 'reference') };
  }
  if (mode === 'spaces') {
    const projects = view.items.filter((n) => n.kind === 'project');
    const columns = Math.max(1, Math.ceil(Math.sqrt(projects.length)));
    const groups: Node[] = [];
    let top = 0;
    for (let row = 0; row < Math.ceil(projects.length / columns); row++) {
      let rowHeight = 0;
      projects.slice(row * columns, (row + 1) * columns).forEach((p, col) => {
        const members = nodes.filter((n) => n.data.project === p.project && n.id !== p.id);
        const height = 142 + Math.ceil(members.length / 2) * 86;
        rowHeight = Math.max(rowHeight, height);
        const groupId = `space:${p.id}`;
        groups.push({
          id: groupId,
          type: 'group',
          position: { x: col * 570, y: top },
          data: {},
          style: { width: 524, height },
          selectable: false,
          focusable: false,
          className: 'project-space',
        });
        const projectNode = nodes.find((n) => n.id === p.id)!;
        projectNode.parentId = groupId;
        projectNode.position = { x: 22, y: 20 };
        members.forEach((n, index) => {
          n.parentId = groupId;
          n.position = { x: 22 + (index % 2) * 254, y: 118 + Math.floor(index / 2) * 86 };
        });
      });
      top += rowHeight + 56;
    }
    // Membership is conveyed by containment; only cross-space dependencies are drawn.
    return {
      nodes: [...groups, ...nodes],
      edges: edges.filter((_, i) => view.links[i].kind === 'dependency'),
    };
  }
  if (mode === 'access') {
    // A two-column projection is linear in node count; no iterative force or
    // crossing-minimization work runs on every snapshot for this bipartite view.
    for (const kind of ['session', 'memory']) {
      const column = nodes.filter((n) => n.data.kind === kind);
      column.forEach((n, i) => {
        n.position = { x: kind === 'session' ? 0 : 510, y: i * 98 };
      });
    }
    return { nodes, edges };
  }
  const g = new dagre.graphlib.Graph();
  g.setGraph({
    rankdir: 'LR',
    ranksep: 120,
    nodesep: 42,
    marginx: 40,
    marginy: 40,
  });
  g.setDefaultEdgeLabel(() => ({}));
  nodes.forEach((n) => g.setNode(n.id, { width: 224, height: 72 }));
  edges.forEach((e) => g.setEdge(e.source, e.target));
  dagre.layout(g);
  nodes.forEach((n) => {
    const p = g.node(n.id);
    n.position = { x: p.x - 112, y: p.y - 36 };
  });
  return { nodes, edges };
}

function DependencyMatrix({
  view,
  onSelect,
}: {
  view: ReturnType<typeof graphForMode>;
  onSelect: (n: GraphItem) => void;
}) {
  const connections = new Set(view.links.map((e) => JSON.stringify([e.source, e.target])));
  return (
    <div className="matrix-scroll">
      <table className="dependency-matrix">
        <caption>
          Consumer rows → provider columns. A filled cell is a stored dependency; an empty cell
          makes no access claim.
        </caption>
        <thead>
          <tr>
            <th scope="col">CONSUMER ↓ / PROVIDER →</th>
            {view.items.map((p) => (
              <th scope="col" key={p.id}>
                <span>{p.title}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {view.items.map((row) => (
            <tr key={row.id}>
              <th scope="row">
                <button className="matrix-project" onClick={() => onSelect(row)}>
                  <Icon name="project" size={14} />
                  {row.title}
                </button>
              </th>
              {view.items.map((col) => {
                const linked = connections.has(JSON.stringify([row.id, col.id]));
                return (
                  <td
                    key={col.id}
                    className={linked ? 'linked' : row.id === col.id ? 'diagonal' : ''}
                  >
                    {linked ? (
                      <button
                        onClick={() => onSelect(row)}
                        aria-label={`${row.title} depends on ${col.title}`}
                        title={`${row.title} depends on ${col.title}`}
                      >
                        <Icon name="link" size={16} />
                      </button>
                    ) : (
                      <span aria-label="No stored dependency">·</span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function GraphExplorer({ data, project }: { data: Snapshot; project: string }) {
  const [mode, setMode] = useState<GraphMode>('atlas');
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [wide, setWide] = useState(false);
  const flow = useRef<ReactFlowInstance | null>(null);
  const model = useMemo(() => graphModel(data, project), [data, project]);
  const view = useMemo(() => graphForMode(model, mode, expanded), [model, mode, expanded]);
  const diagram = useMemo(
    () => (mode === 'matrix' || mode === 'atlas' ? { nodes: [], edges: [] } : layout(view, mode)),
    [view, mode],
  );
  const selected = model.items.find((n) => n.id === selectedId);
  const term = search.trim().toLowerCase();
  const matches = term
    ? view.items.filter((n) =>
        `${n.title} ${n.subtitle} ${n.project} ${String(n.details.id)}`
          .toLowerCase()
          .includes(term),
      )
    : [];
  const activeIds = new Set(
    selected
      ? [
          selected.id,
          ...view.links
            .filter((e) => e.source === selected.id || e.target === selected.id)
            .flatMap((e) => [e.source, e.target]),
        ]
      : [],
  );
  const nodes = diagram.nodes.map((n) => ({
    ...n,
    selected: n.id === selectedId,
    style: {
      ...n.style,
      opacity: n.type === 'group' || !selected || activeIds.has(n.id) ? 1 : 0.32,
    } as CSSProperties,
  }));
  const edges = diagram.edges.map((e) => ({
    ...e,
    style: {
      ...e.style,
      opacity: !selected || e.source === selected.id || e.target === selected.id ? 1 : 0.16,
    },
  }));
  const select = (n: GraphItem) => {
    setSelectedId(n.id);
    setSearch('');
  };
  const relationshipCount =
    mode === 'matrix' || mode === 'atlas' ? view.links.length : diagram.edges.length;
  return (
    <section className={`explorer ${wide ? 'expanded' : ''}`}>
      <div className="view-options" aria-label="Graph perspectives">
        {modes.map((m, i) => (
          <button
            key={m.id}
            aria-pressed={mode === m.id}
            onClick={() => {
              setMode(m.id);
              setSelectedId(null);
              setSearch('');
            }}
          >
            <span className="view-number">0{i + 1}</span>
            <Icon name={m.icon} size={22} />
            <span>
              <strong>{m.title}</strong>
              <small>{m.caption}</small>
            </span>
          </button>
        ))}
      </div>
      <div className="explorer-body">
        <div className="canvas-panel">
          <div className="canvas-toolbar">
            <span className="canvas-title">
              <span className="status-dot" />
              {modes.find((m) => m.id === mode)?.title}
              <small>
                {view.items.length} nodes · {relationshipCount} links
              </small>
            </span>
            <div className="canvas-actions">
              {(mode === 'spaces' || mode === 'atlas' || mode === 'mindmap') && (
                <button aria-pressed={expanded} onClick={() => setExpanded(!expanded)}>
                  <Icon name="layers" size={14} />
                  {expanded ? 'Compact members' : 'Expand members'}
                </button>
              )}
              <button
                onClick={() => {
                  setWide(!wide);
                }}
                aria-label={wide ? 'Reduce graph height' : 'Expand graph height'}
              >
                <Icon name={wide ? 'minimize' : 'expand'} size={16} />
              </button>
            </div>
          </div>
          <div className="graph-canvas">
            {mode === 'atlas' ? (
              <Suspense fallback={<div className="graph-empty">Opening the spatial atlas…</div>}>
                <Atlas3D
                  items={view.items}
                  links={view.links}
                  selectedId={selectedId}
                  onSelect={select}
                  onFallback={() => setMode('spaces')}
                />
              </Suspense>
            ) : mode === 'matrix' ? (
              <DependencyMatrix view={view} onSelect={select} />
            ) : view.items.length ? (
              <ReactFlow<Node, Edge>
                key={`${mode}:${project}:${expanded}`}
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                onInit={(instance) => {
                  flow.current = instance;
                }}
                nodesDraggable={false}
                nodesConnectable={false}
                edgesFocusable={false}
                elementsSelectable
                onNodeClick={(_, node) => {
                  if (node.type === 'context') select(node.data as GraphItem);
                }}
                onPaneClick={() => setSelectedId(null)}
                fitView
                fitViewOptions={{ padding: 0.18, maxZoom: 1.05 }}
                minZoom={0.035}
                maxZoom={1.7}
                colorMode="dark"
                zoomOnScroll={false}
                zoomActivationKeyCode={['Meta', 'Control']}
                preventScrolling={false}
                onlyRenderVisibleElements
              >
                <Background color="#33534c" gap={24} size={1} />
                <Controls showInteractive={false} />
                <MiniMap
                  pannable
                  zoomable
                  nodeColor={(n) =>
                    n.data.kind === 'project'
                      ? '#a3dfc5'
                      : n.data.kind === 'session'
                        ? '#b8b4eb'
                        : '#4d8b76'
                  }
                  maskColor="#0c1f1acc"
                />
              </ReactFlow>
            ) : (
              <div className="graph-empty">
                <Icon name={mode === 'access' ? 'activity' : 'spaces'} size={40} />
                <h3>
                  {mode === 'access'
                    ? 'No linked activity in this sample'
                    : 'A little space to grow'}
                </h3>
                <p>
                  {mode === 'access'
                    ? 'Successful events need a loaded session and a matching record reference. Other activity is still visible below.'
                    : 'Projects will appear after the collector includes them.'}
                </p>
              </div>
            )}
            <div className="graph-watermark">
              relory<span>CONTEXT ATLAS</span>
            </div>
          </div>
          <div className="canvas-caption">
            <span>
              {mode === 'atlas'
                ? 'Project anchors · context satellites · mint membership · amber dependencies · lilac references'
                : mode === 'mindmap'
                  ? 'Radial project membership · context organization, not inferred semantics'
                  : mode === 'spaces'
                    ? 'Containment = project membership · amber = depends on'
                    : mode === 'dependencies' || mode === 'matrix'
                      ? 'Directed consumer → provider · stored dependencies only'
                      : 'Dashed session → record · references, including publish and retrieval'}
            </span>
            <small>
              {view.omittedLinks > 0
                ? `${view.omittedLinks} reference links hidden · 600-link display cap`
                : ['spaces', 'atlas', 'mindmap'].includes(mode) && !expanded && view.omitted > 0
                  ? `${view.omitted} members hidden · expand to see all loaded`
                  : 'Metadata only · snapshot, not a live connection'}
            </small>
          </div>
        </div>
        <aside className="inspector">
          <div className="inspector-title">
            <span className="eyebrow">EXPLORER</span>
            <Icon name="inspect" size={17} />
          </div>
          <label className="node-search">
            <Icon name="search" size={15} />
            <input
              aria-label="Find a graph node"
              placeholder="Find a project, person or context…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          {term ? (
            <div className="node-results">
              <small>{matches.length} matches in this view</small>
              {matches.map((n) => (
                <button key={n.id} onClick={() => select(n)}>
                  <Icon name={glyph[n.kind]} size={16} />
                  <span>
                    {n.title}
                    <small>{n.subtitle}</small>
                  </span>
                </button>
              ))}
            </div>
          ) : selected ? (
            <>
              <div className={`inspected-icon ${selected.kind}`}>
                <Icon name={glyph[selected.kind]} size={26} />
              </div>
              <span className="eyebrow">{selected.kind}</span>
              <h3>{selected.title}</h3>
              <InspectorDetails node={selected} data={data} />
              {mode !== 'matrix' && mode !== 'atlas' && (
                <button
                  className="secondary"
                  onClick={() => {
                    void flow.current?.fitView({
                      nodes: view.items
                        .filter((n) => activeIds.has(n.id))
                        .map((n) => ({ id: n.id })),
                      padding: 0.35,
                      maxZoom: 1.2,
                    });
                  }}
                >
                  <Icon name="inspect" size={14} />
                  Focus neighborhood
                </button>
              )}
              <button className="secondary" onClick={() => setSelectedId(null)}>
                <Icon name="close" size={14} />
                Clear selection
              </button>
            </>
          ) : (
            <>
              <div className="inspector-art">
                <span />
                <span />
                <Icon name="map" size={50} />
              </div>
              <h3>
                Follow the knowledge.
                <br />
                Find the people.
              </h3>
              <p>Select a node to trace its neighborhood and inspect its metadata.</p>
              <div className="node-counts">
                {(['project', 'memory', 'session'] as const).map((kind) => (
                  <div key={kind}>
                    <Icon name={glyph[kind]} size={15} />
                    <span>
                      {kind === 'memory'
                        ? 'Memories'
                        : kind === 'project'
                          ? 'Projects'
                          : 'Sessions'}
                    </span>
                    <b>{model.items.filter((n) => n.kind === kind).length}</b>
                  </div>
                ))}
              </div>
              <small>
                Loaded snapshot counts. Lines describe structure and observed references; they do
                not grant access or prove a result was used.
              </small>
            </>
          )}
        </aside>
      </div>
    </section>
  );
}
