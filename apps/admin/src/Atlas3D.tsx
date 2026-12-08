import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import ForceGraph3D, { type ForceGraphMethods, type NodeObject } from 'react-force-graph-3d';
import {
  Group,
  Mesh,
  SphereGeometry,
  MeshStandardMaterial,
  RingGeometry,
  MeshBasicMaterial,
  DoubleSide,
} from 'three';
import SpriteText from 'three-spritetext';
import type { GraphItem, GraphLink } from './graph-model';
import { Icon } from './Icons';
import { atlasLayout, type AtlasNode } from './atlas-layout';

const colors = { project: '#b9e7a5', memory: '#5eaf94', session: '#b9b1f2' };
class WebGLBoundary extends Component<
  { children: ReactNode; fallback: () => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <div className="graph-empty">
        <Icon name="map" size={36} />
        <h3>Use the 2D workspace on this device</h3>
        <p>The 3D renderer is unavailable. The same project data is available in Project spaces.</p>
        <button onClick={this.props.fallback}>Open project spaces</button>
      </div>
    ) : (
      this.props.children
    );
  }
}
export default function Atlas3D({
  items,
  links,
  selectedId,
  onSelect,
  onFallback,
}: {
  items: GraphItem[];
  links: GraphLink[];
  selectedId: string | null;
  onSelect: (n: GraphItem) => void;
  onFallback: () => void;
}) {
  return (
    <WebGLBoundary fallback={onFallback}>
      <Scene items={items} links={links} selectedId={selectedId} onSelect={onSelect} />
    </WebGLBoundary>
  );
}
function Scene({
  items,
  links,
  selectedId,
  onSelect,
}: {
  items: GraphItem[];
  links: GraphLink[];
  selectedId: string | null;
  onSelect: (n: GraphItem) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const graph = useRef<ForceGraphMethods<AtlasNode, GraphLink> | undefined>(undefined);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [labels, setLabels] = useState(false);
  const [orbit, setOrbit] = useState(false);
  const hasFitted = useRef(false);
  const [hover, setHover] = useState<AtlasNode | null>(null);
  // Snapshot timestamps do not reset dragged nodes or camera orientation.
  const signature = JSON.stringify([
    items.map(({ id, kind, project, title, subtitle }) => ({ id, kind, project, title, subtitle })),
    links,
  ]);
  const graphData = useMemo(() => atlasLayout(items, links), [signature]);
  const active = new Set(
    selectedId
      ? [
          selectedId,
          ...links
            .filter((l) => l.source === selectedId || l.target === selectedId)
            .flatMap((l) => [l.source, l.target]),
        ]
      : [],
  );
  const resources = useRef<Map<string, Group>>(new Map());
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry)
        setSize({
          width: Math.floor(entry.contentRect.width),
          height: Math.floor(entry.contentRect.height),
        });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const visibility = () => {
      if (document.hidden) graph.current?.pauseAnimation();
      else graph.current?.resumeAnimation();
    };
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, []);
  useEffect(() => {
    if (!orbit) return;
    let frame = 0;
    let angle = 0;
    const tick = () => {
      if (!document.hidden) {
        angle += 0.0015;
        graph.current?.cameraPosition({
          x: Math.sin(angle) * 480,
          y: 180,
          z: Math.cos(angle) * 480,
        });
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [orbit]);
  function disposeGroup(group: Group) {
    group.traverse((obj) => {
      if (obj instanceof Mesh) {
        obj.geometry.dispose();
        (Array.isArray(obj.material) ? obj.material : [obj.material]).forEach((m) => m.dispose());
      }
      if (obj instanceof SpriteText) {
        obj.material.map?.dispose();
        obj.material.dispose();
      }
    });
  }
  useEffect(() => {
    const allocated = resources.current;
    return () => {
      allocated.forEach(disposeGroup);
      allocated.clear();
    };
  }, []);
  useEffect(() => {
    const ids = new Set(graphData.nodes.map((n) => n.id));
    resources.current.forEach((group, id) => {
      if (!ids.has(id)) {
        disposeGroup(group);
        resources.current.delete(id);
      }
    });
  }, [graphData]);
  const makeNode = useCallback(
    (node: NodeObject<AtlasNode>) => {
      const previous = resources.current.get(node.id);
      if (previous) disposeGroup(previous);
      const group = new Group();
      const color = colors[node.kind];
      const opacity = !selectedId || active.has(node.id) ? 1 : 0.18;
      group.add(
        new Mesh(
          new SphereGeometry(
            node.kind === 'project' ? 8 : node.kind === 'session' ? 4.8 : 3.8,
            18,
            12,
          ),
          new MeshStandardMaterial({
            color,
            emissive: color,
            emissiveIntensity: node.kind === 'project' ? 0.35 : 0.1,
            transparent: true,
            opacity,
            roughness: 0.45,
            metalness: 0.15,
          }),
        ),
      );
      if (node.kind === 'project') {
        const ring = new Mesh(
          new RingGeometry(10, 10.5, 48),
          new MeshBasicMaterial({
            color,
            transparent: true,
            opacity: 0.45 * opacity,
            side: DoubleSide,
          }),
        );
        ring.rotation.x = Math.PI / 2;
        group.add(ring);
        group.add(
          new Mesh(
            new SphereGeometry(92, 24, 12),
            new MeshBasicMaterial({
              color: '#649583',
              wireframe: true,
              transparent: true,
              opacity: 0.035 * opacity,
              depthWrite: false,
            }),
          ),
        );
        const orbitRing = new Mesh(
          new RingGeometry(88, 88.25, 80),
          new MeshBasicMaterial({
            color: '#8bb9a0',
            side: DoubleSide,
            transparent: true,
            opacity: 0.16 * opacity,
            depthWrite: false,
          }),
        );
        orbitRing.rotation.x = Math.PI / 2;
        group.add(orbitRing);
      }
      if (node.kind === 'project' || labels || node.id === selectedId) {
        const sprite = new SpriteText(
          node.title.length > 56 ? node.title.slice(0, 53) + '…' : node.title,
        );
        sprite.color = node.kind === 'project' ? '#e2efd9' : '#cfddd2';
        sprite.textHeight = node.kind === 'project' ? 8 : 4.5;
        sprite.backgroundColor = 'rgba(12,29,26,.85)';
        sprite.padding = [1.5, 3];
        sprite.borderRadius = 2;
        sprite.position.y = node.kind === 'project' ? 17 : 9;
        sprite.material.opacity = opacity;
        group.add(sprite);
      }
      resources.current.set(node.id, group);
      return group;
    },
    [labels, selectedId, signature],
  );
  function home(duration = 500) {
    const projects = new Set(items.map((n) => n.project)).size;
    const scale =
      (size.width < size.height ? 1.45 : 1) *
      (projects <= 1 ? 0.7 : Math.max(160, projects * 42) / 160);
    graph.current?.cameraPosition(
      { x: 330 * scale, y: 210 * scale, z: 420 * scale },
      { x: 0, y: 0, z: 0 },
      duration,
    );
  }
  useEffect(() => {
    if (size.width && graph.current && !hasFitted.current) {
      home(0);
      hasFitted.current = true;
    }
  }, [size.width, size.height]);
  function focus() {
    const n = graphData.nodes.find((n) => n.id === selectedId);
    if (n) {
      setOrbit(false);
      graph.current?.cameraPosition(
        { x: n.x + 95, y: n.y + 70, z: n.z + 150 },
        { x: n.x, y: n.y, z: n.z },
        600,
      );
    } else home();
  }
  return (
    <div className="atlas-3d" ref={container} aria-label="Interactive 3D context atlas">
      {size.width > 0 && size.height > 0 && (
        <ForceGraph3D<AtlasNode, GraphLink>
          ref={graph}
          graphData={graphData}
          width={size.width}
          height={size.height}
          backgroundColor="#0e2423"
          nodeThreeObject={makeNode}
          nodeLabel={() => ''}
          linkLabel={() => ''}
          linkColor={(l) =>
            l.kind === 'dependency' ? '#efc58b' : l.kind === 'reference' ? '#9c99ca' : '#568875'
          }
          linkWidth={(l) => (l.kind === 'dependency' ? 1.1 : 0.4)}
          linkOpacity={0.55}
          linkDirectionalArrowLength={(l) => (l.kind === 'dependency' ? 4 : 0)}
          linkCurvature={(l) => (l.kind === 'reference' ? 0.12 : 0)}
          cooldownTicks={1}
          enableNodeDrag
          onNodeClick={(n) => onSelect(n)}
          onNodeHover={(n) => setHover(n ?? null)}
          onBackgroundClick={() => setHover(null)}
          onEngineStop={() => {
            if (!hasFitted.current) {
              home(0);
              hasFitted.current = true;
            }
          }}
          showNavInfo={false}
          controlType="orbit"
          rendererConfig={{ antialias: true, alpha: false }}
        />
      )}
      <div className="atlas-overline">
        <span className="atlas-live-dot" />
        SPATIAL CONTEXT EXPLORER<span>3D</span>
      </div>
      <div className="atlas-instructions">
        Drag to orbit · scroll to zoom · right-drag to pan · select a node
      </div>
      <div className="atlas-controls">
        <button aria-pressed={labels} onClick={() => setLabels(!labels)}>
          <Icon name="layers" size={15} />
          Labels
        </button>
        <button aria-pressed={orbit} onClick={() => setOrbit(!orbit)}>
          <Icon name="orbit" size={15} />
          {orbit ? 'Stop orbit' : 'Orbit'}
        </button>
        <button onClick={focus}>
          <Icon name="inspect" size={15} />
          {selectedId ? 'Focus node' : 'Fit scene'}
        </button>
      </div>
      {hover && (
        <div className="atlas-tooltip">
          <strong>{hover.title}</strong>
          <span>{hover.subtitle}</span>
        </div>
      )}
      <div className="atlas-color-legend">
        <span>
          <i style={{ background: colors.project }} />
          Projects
        </span>
        <span>
          <i style={{ background: colors.memory }} />
          Memories
        </span>
        <span>
          <i style={{ background: colors.session }} />
          Agents
        </span>
      </div>
    </div>
  );
}
