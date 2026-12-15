import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AmbientLight } from 'three/src/lights/AmbientLight.js';
import { ArrowHelper } from 'three/src/helpers/ArrowHelper.js';
import { BufferGeometry } from 'three/src/core/BufferGeometry.js';
import { CanvasTexture } from 'three/src/textures/CanvasTexture.js';
import { Color } from 'three/src/math/Color.js';
import { DirectionalLight } from 'three/src/lights/DirectionalLight.js';
import { DoubleSide } from 'three/src/constants.js';
import { Group } from 'three/src/objects/Group.js';
import { Line } from 'three/src/objects/Line.js';
import { LineBasicMaterial } from 'three/src/materials/LineBasicMaterial.js';
import { Mesh } from 'three/src/objects/Mesh.js';
import { MeshBasicMaterial } from 'three/src/materials/MeshBasicMaterial.js';
import { MeshStandardMaterial } from 'three/src/materials/MeshStandardMaterial.js';
import { PerspectiveCamera } from 'three/src/cameras/PerspectiveCamera.js';
import { Plane } from 'three/src/math/Plane.js';
import { Raycaster } from 'three/src/core/Raycaster.js';
import { RingGeometry } from 'three/src/geometries/RingGeometry.js';
import { Scene as ThreeScene } from 'three/src/scenes/Scene.js';
import { SphereGeometry } from 'three/src/geometries/SphereGeometry.js';
import { Sprite } from 'three/src/objects/Sprite.js';
import { SpriteMaterial } from 'three/src/materials/SpriteMaterial.js';
import { Vector2 } from 'three/src/math/Vector2.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { WebGLRenderer } from 'three/src/renderers/WebGLRenderer.js';
import type { Object3D } from 'three/src/core/Object3D.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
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

function labelSprite(text: string, color: string, textHeight: number) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) return null;
  const fontSize = Math.max(18, Math.round(textHeight * 4));
  context.font = `600 ${fontSize}px system-ui, sans-serif`;
  const label = text.length > 56 ? `${text.slice(0, 53)}…` : text;
  const width = Math.ceil(context.measureText(label).width) + fontSize * 1.4;
  canvas.width = Math.min(1024, Math.max(64, width));
  canvas.height = fontSize * 2.2;
  context.font = `600 ${fontSize}px system-ui, sans-serif`;
  context.fillStyle = 'rgba(12,29,26,.85)';
  context.roundRect(0, 0, canvas.width, canvas.height, fontSize * 0.35);
  context.fill();
  context.fillStyle = color;
  context.textBaseline = 'middle';
  context.fillText(label, fontSize * 0.7, canvas.height / 2);
  const texture = new CanvasTexture(canvas);
  const sprite = new Sprite(
    new SpriteMaterial({ map: texture, transparent: true, depthTest: false }),
  );
  sprite.scale.set((canvas.width / canvas.height) * textHeight * 1.1, textHeight * 1.1, 1);
  return sprite;
}

function disposeGroup(group: Group) {
  group.traverse((object) => {
    if (object instanceof Mesh || object instanceof Line) {
      object.geometry.dispose();
      const material = object.material;
      (Array.isArray(material) ? material : [material]).forEach((entry) => {
        entry.map?.dispose();
        entry.dispose();
      });
    }
    if (object instanceof Sprite) {
      object.material.map?.dispose();
      object.material.dispose();
    }
  });
}

function findNodeHit(raycaster: Raycaster, pointer: Vector2, nodes: Group[]): AtlasNode | null {
  raycaster.setFromCamera(pointer, raycaster.camera!);
  const hit = raycaster.intersectObjects(nodes, true)[0]?.object;
  let current: Object3D | null = hit ?? null;
  while (current) {
    if (current.userData.node) return current.userData.node as AtlasNode;
    current = current.parent;
  }
  return null;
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
  const renderer = useRef<WebGLRenderer | null>(null);
  const camera = useRef<PerspectiveCamera | null>(null);
  const controls = useRef<OrbitControls | null>(null);
  const nodeRoot = useRef<Group | null>(null);
  const linkRoot = useRef<Group | null>(null);
  const nodeGroups = useRef<Map<string, Group>>(new Map());
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [labels, setLabels] = useState(false);
  const [orbit, setOrbit] = useState(false);
  const [hover, setHover] = useState<AtlasNode | null>(null);
  const orbitRef = useRef(false);
  const hasFitted = useRef(false);
  const angle = useRef(0);
  const raycaster = useRef(new Raycaster());
  const pointer = useRef(new Vector2());
  const drag = useRef<{
    node: AtlasNode;
    moved: boolean;
    startX: number;
    startY: number;
  } | null>(null);
  const dirty = useRef(true);
  // Snapshot timestamps can change without changing the visible graph. Keep
  // the scene (and therefore dragged nodes and camera) stable in that case.
  const signature = JSON.stringify([
    items.map(({ id, kind, project, title, subtitle }) => ({ id, kind, project, title, subtitle })),
    links,
  ]);
  const graphData = useMemo(() => atlasLayout(items, links), [signature]);
  const active = useMemo(
    () =>
      new Set(
        selectedId
          ? [
              selectedId,
              ...links
                .filter((l) => l.source === selectedId || l.target === selectedId)
                .flatMap((l) => [l.source, l.target]),
            ]
          : [],
      ),
    [links, selectedId],
  );

  useEffect(() => {
    orbitRef.current = orbit;
    dirty.current = true;
  }, [orbit]);

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const nextScene = new ThreeScene();
    nextScene.background = new Color('#0e2423');
    const nextCamera = new PerspectiveCamera(42, 1, 1, 5000);
    nextCamera.position.set(330, 210, 420);
    const nextRenderer = new WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    nextRenderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    nextRenderer.domElement.setAttribute('aria-label', 'Interactive 3D context atlas');
    const nextControls = new OrbitControls(nextCamera, nextRenderer.domElement);
    nextControls.enableDamping = true;
    nextControls.dampingFactor = 0.08;
    nextControls.minDistance = 80;
    nextControls.maxDistance = 1800;
    nextControls.addEventListener('change', () => {
      dirty.current = true;
    });
    nextScene.add(new AmbientLight('#a7d6c0', 1.5));
    const key = new DirectionalLight('#efffe8', 2.3);
    key.position.set(240, 340, 300);
    nextScene.add(key);
    const nextNodeRoot = new Group();
    const nextLinkRoot = new Group();
    nextScene.add(nextLinkRoot, nextNodeRoot);
    el.appendChild(nextRenderer.domElement);
    renderer.current = nextRenderer;
    camera.current = nextCamera;
    controls.current = nextControls;
    nodeRoot.current = nextNodeRoot;
    linkRoot.current = nextLinkRoot;
    const resize = () => {
      const width = Math.floor(el.clientWidth);
      const height = Math.floor(el.clientHeight);
      if (!width || !height) return;
      nextCamera.aspect = width / height;
      nextCamera.updateProjectionMatrix();
      nextRenderer.setSize(width, height, false);
      dirty.current = true;
      setSize({ width, height });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    let frame = 0;
    const render = () => {
      if (!document.hidden && (orbitRef.current || dirty.current)) {
        if (orbitRef.current) {
          angle.current += 0.0015;
          nextCamera.position.set(
            Math.sin(angle.current) * 480,
            180,
            Math.cos(angle.current) * 480,
          );
          nextControls.target.set(0, 0, 0);
        }
        dirty.current = false;
        nextControls.update();
        nextRenderer.render(nextScene, nextCamera);
      }
      frame = requestAnimationFrame(render);
    };
    frame = requestAnimationFrame(render);
    const visibility = () => {
      nextControls.enabled = !document.hidden;
    };
    document.addEventListener('visibilitychange', visibility);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', visibility);
      observer.disconnect();
      nextControls.dispose();
      nextRenderer.dispose();
      nextRenderer.domElement.remove();
      renderer.current = null;
      camera.current = null;
      controls.current = null;
      nodeRoot.current = null;
      linkRoot.current = null;
    };
  }, []);

  function updateLinks() {
    const root = linkRoot.current;
    if (!root) return;
    links.forEach((link, index) => {
      const source = nodeGroups.current.get(link.source)?.position;
      const target = nodeGroups.current.get(link.target)?.position;
      const linkGroup = root.children[index];
      if (!source || !target || !(linkGroup instanceof Group)) return;
      const line = linkGroup.children[0];
      if (!(line instanceof Line)) return;
      line.geometry.setFromPoints(linkPoints(source, target, link.kind));
      line.geometry.attributes.position.needsUpdate = true;
      const arrow = linkGroup.children[1];
      if (link.kind === 'dependency' && arrow instanceof ArrowHelper) {
        const direction = new Vector3().subVectors(target, source);
        const length = direction.length();
        arrow.setDirection(direction.normalize());
        const arrowLength = Math.min(18, Math.max(6, length * 0.18));
        arrow.position
          .copy(source)
          .addScaledVector(direction, Math.max(0, length * 0.65 - arrowLength * 0.5));
        arrow.setLength(arrowLength, 4, 3);
      }
    });
    dirty.current = true;
  }

  function linkPoints(source: Vector3, target: Vector3, kind: GraphLink['kind']) {
    if (kind !== 'reference') return [source, target];
    const direction = new Vector3().subVectors(target, source);
    const bend = new Vector3().crossVectors(direction, new Vector3(0, 1, 0));
    if (bend.lengthSq() < 0.001) bend.crossVectors(direction, new Vector3(1, 0, 0));
    bend.normalize().multiplyScalar(direction.length() * 0.12);
    return [source, new Vector3().addVectors(source, target).multiplyScalar(0.5).add(bend), target];
  }

  useEffect(() => {
    const canvas = renderer.current?.domElement;
    const currentCamera = camera.current;
    const currentControls = controls.current;
    if (!canvas || !currentCamera || !currentControls) return;
    const updatePointer = (event: PointerEvent) => {
      const bounds = canvas.getBoundingClientRect();
      pointer.current.set(
        ((event.clientX - bounds.left) / bounds.width) * 2 - 1,
        -((event.clientY - bounds.top) / bounds.height) * 2 + 1,
      );
    };
    const hitNode = () => {
      raycaster.current.camera = currentCamera;
      return findNodeHit(raycaster.current, pointer.current, [...nodeGroups.current.values()]);
    };
    const down = (event: PointerEvent) => {
      updatePointer(event);
      const node = hitNode();
      if (node) {
        drag.current = {
          node,
          moved: false,
          startX: event.clientX,
          startY: event.clientY,
        };
        currentControls.enabled = false;
        canvas.setPointerCapture(event.pointerId);
      }
    };
    const move = (event: PointerEvent) => {
      updatePointer(event);
      if (drag.current) {
        const point = new Vector3();
        const normal = new Vector3();
        currentCamera.getWorldDirection(normal);
        const plane = new Plane().setFromNormalAndCoplanarPoint(
          normal,
          new Vector3(drag.current.node.x, drag.current.node.y, drag.current.node.z),
        );
        raycaster.current.setFromCamera(pointer.current, currentCamera);
        if (raycaster.current.ray.intersectPlane(plane, point)) {
          const node = drag.current.node;
          node.x = point.x;
          node.y = point.y;
          node.z = point.z;
          node.fx = point.x;
          node.fy = point.y;
          node.fz = point.z;
          nodeGroups.current.get(node.id)?.position.copy(point);
          drag.current.moved ||=
            Math.hypot(event.clientX - drag.current.startX, event.clientY - drag.current.startY) >
            4;
          updateLinks();
        }
        return;
      }
      setHover(hitNode());
    };
    const up = (event: PointerEvent) => {
      if (!drag.current) return;
      const { node, moved } = drag.current;
      drag.current = null;
      currentControls.enabled = true;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      if (!moved) onSelect(node);
    };
    const cancel = (event: PointerEvent) => {
      if (!drag.current) return;
      drag.current = null;
      currentControls.enabled = true;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    };
    const leave = () => {
      if (!drag.current) setHover(null);
    };
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', cancel);
    canvas.addEventListener('pointerleave', leave);
    return () => {
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('pointercancel', cancel);
      canvas.removeEventListener('pointerleave', leave);
    };
  }, [onSelect, size.height, size.width]);

  useEffect(() => {
    const root = nodeRoot.current;
    const linksRoot = linkRoot.current;
    if (!root || !linksRoot) return;
    nodeGroups.current.forEach(disposeGroup);
    nodeGroups.current.clear();
    root.clear();
    disposeGroup(linksRoot);
    linksRoot.clear();
    const nodesById = new Map(graphData.nodes.map((node) => [node.id, node]));
    graphData.nodes.forEach((node) => {
      const group = new Group();
      group.position.set(node.x, node.y, node.z);
      group.userData.node = node;
      const color = colors[node.kind];
      const opacity = !selectedId || active.has(node.id) ? 1 : 0.18;
      group.add(
        new Mesh(
          new SphereGeometry(
            node.kind === 'project' ? 8 : node.kind === 'session' ? 4.8 : 3.8,
            12,
            8,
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
          new RingGeometry(10, 10.5, 32),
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
            new SphereGeometry(92, 16, 8),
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
          new RingGeometry(88, 88.25, 48),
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
        const label = labelSprite(
          node.title,
          node.kind === 'project' ? '#e2efd9' : '#cfddd2',
          node.kind === 'project' ? 16 : 9,
        );
        if (label) {
          label.position.y = node.kind === 'project' ? 27 : 15;
          label.material.opacity = opacity;
          group.add(label);
        }
      }
      nodeGroups.current.set(node.id, group);
      root.add(group);
    });
    links.forEach((link) => {
      const source = nodesById.get(link.source);
      const target = nodesById.get(link.target);
      if (!source || !target) return;
      const material = new LineBasicMaterial({
        color:
          link.kind === 'dependency'
            ? '#efc58b'
            : link.kind === 'reference'
              ? '#9c99ca'
              : '#568875',
        transparent: true,
        opacity: 0.55,
        linewidth: link.kind === 'dependency' ? 2 : 1,
      });
      const sourcePosition = new Vector3(source.x, source.y, source.z);
      const targetPosition = new Vector3(target.x, target.y, target.z);
      const group = new Group();
      group.add(
        new Line(
          new BufferGeometry().setFromPoints(linkPoints(sourcePosition, targetPosition, link.kind)),
          material,
        ),
      );
      if (link.kind === 'dependency') {
        const direction = new Vector3().subVectors(targetPosition, sourcePosition);
        const length = direction.length();
        const arrowLength = Math.min(18, Math.max(6, length * 0.18));
        direction.normalize();
        group.add(
          new ArrowHelper(
            direction,
            sourcePosition
              .clone()
              .addScaledVector(direction, Math.max(0, length * 0.65 - arrowLength * 0.5)),
            arrowLength,
            material.color,
            4,
            3,
          ),
        );
      }
      linksRoot.add(group);
    });
    dirty.current = true;
    updateLinks();
    if (size.width && !hasFitted.current) {
      home();
      hasFitted.current = true;
    }
    return () => {
      nodeGroups.current.forEach(disposeGroup);
      nodeGroups.current.clear();
      root.clear();
      disposeGroup(linksRoot);
      linksRoot.clear();
    };
  }, [active, graphData, labels, links, selectedId, size.width]);

  function home() {
    const currentCamera = camera.current;
    const currentControls = controls.current;
    if (!currentCamera || !currentControls) return;
    const projects = new Set(items.map((n) => n.project)).size;
    const scale =
      (size.width < size.height ? 1.45 : 1) *
      (projects <= 1 ? 1 : Math.max(160, projects * 42) / 160);
    const target = new Vector3(330 * scale, 210 * scale, 420 * scale);
    currentCamera.position.copy(target);
    currentControls.target.set(0, 0, 0);
    currentControls.update();
  }

  function focus() {
    const node = graphData.nodes.find((entry) => entry.id === selectedId);
    if (!node) {
      home();
      return;
    }
    setOrbit(false);
    camera.current?.position.set(node.x + 95, node.y + 70, node.z + 150);
    controls.current?.target.set(node.x, node.y, node.z);
  }

  return (
    <div className="atlas-3d" ref={container}>
      <div className="atlas-instructions">Drag to orbit. Scroll to zoom.</div>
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
