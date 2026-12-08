import {
  Network,
  Workflow,
  FolderKanban,
  BrainCircuit,
  Upload,
  Download,
  ShieldCheck,
  RefreshCw,
  SlidersHorizontal,
  Waypoints,
  ScanSearch,
  ArrowRight,
  LogOut,
  Check,
  TriangleAlert,
  Clock,
  GitBranch,
  Boxes,
  Grid2X2,
  Layers3,
  Search,
  Maximize2,
  Minimize2,
  X,
  Orbit,
  UsersRound,
  Server,
  LayoutDashboard,
  ChevronRight,
  KeyRound,
  Bot,
} from 'lucide-react';

const icons = {
  overview: Network,
  activity: Workflow,
  agent: Network,
  project: FolderKanban,
  memory: BrainCircuit,
  upload: Upload,
  download: Download,
  shield: ShieldCheck,
  refresh: RefreshCw,
  filter: SlidersHorizontal,
  map: Waypoints,
  inspect: ScanSearch,
  arrow: ArrowRight,
  logout: LogOut,
  check: Check,
  warning: TriangleAlert,
  clock: Clock,
  link: GitBranch,
  spaces: Boxes,
  matrix: Grid2X2,
  layers: Layers3,
  search: Search,
  expand: Maximize2,
  minimize: Minimize2,
  close: X,
  orbit: Orbit,
  users: UsersRound,
  system: Server,
  dashboard: LayoutDashboard,
  chevron: ChevronRight,
  key: KeyRound,
  bot: Bot,
};

export type IconName = keyof typeof icons;
export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const Glyph = icons[name];
  return (
    <Glyph className="icon" size={size} strokeWidth={1.7} aria-hidden="true" focusable="false" />
  );
}

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <div className="brand" aria-label={compact ? 'Relory' : 'Relory Console'}>
      <img src="/relory-mark.svg?v=connected" alt="" width="40" height="40" />
      <span className="wordmark">relory{!compact && <small>CONSOLE</small>}</span>
    </div>
  );
}
