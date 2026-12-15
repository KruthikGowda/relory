import type { Snapshot } from './types.js';
import type { View } from './workspace-route.js';

export type Notice = {
  view: View;
  heading: string;
  detail: string;
  count: number;
  priority: 'review' | 'attention';
  target?: string;
};

// Workspace-wide counts only. A notification is never a copy of a private request or memory.
export function notifications(data: Snapshot): Notice[] {
  const items: Notice[] = [];
  const reviews = data.review_counts;
  if (reviews?.access)
    items.push({
      view: 'credentials',
      heading: 'Access requests',
      count: reviews.access,
      priority: 'review',
      detail: 'Check pending requests and approvals that need repair.',
      target: 'access-requests-title',
    });
  if (reviews?.projects)
    items.push({
      view: 'projects',
      heading: 'Project reviews',
      count: reviews.projects,
      priority: 'review',
      detail: reviews.overdue
        ? reviews.overdue + ' overdue. Contributions can continue.'
        : 'Review newly registered repositories.',
      target: 'workspace-reviews-title',
    });
  const sync = data.memory_sync?.entries.filter(
    (e) => !['synced', 'unchanged'].includes(e.status),
  ).length;
  if (sync)
    items.push({
      view: 'sync',
      heading: 'Memory sync',
      count: sync,
      priority: 'review',
      detail: 'Check held, unavailable or unverified entries.',
    });
  const runs = data.observations?.runs.filter((r) => r.status === 'awaiting_review').length;
  if (runs)
    items.push({
      view: 'runs',
      heading: 'Runs awaiting review',
      count: runs,
      priority: 'review',
      detail: 'Inspect the latest reported agent runs.',
    });
  const expiring = data.knowledge_coverage?.reduce((sum, row) => sum + row.expiring, 0);
  if (expiring)
    items.push({
      view: 'coverage',
      heading: 'Expiring memories',
      count: expiring,
      priority: 'attention',
      detail: 'Due within seven days. Check coverage by project.',
    });
  if (data.totals.failures)
    items.push({
      view: 'activity',
      heading: 'Denied or failed operations',
      count: data.totals.failures,
      priority: 'attention',
      detail: 'Last ' + data.window_hours + ' hours. Explore the available event sample.',
    });
  return items;
}
