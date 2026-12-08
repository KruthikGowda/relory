import { expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { LifecycleCoordinator } from '../packages/application/src/lifecycle.js';
import { ContextService } from '../packages/application/src/index.js';
import { fixture } from './helpers.js';

test('native edit advice preserves withheld/stale/resync warnings without overlap or extra model calls', async () => {
  const f = await fixture();
  try {
    const s = await f.session();
    const p = await new ContextService(f.db).authenticate(`Bearer ${s.token}`, s.projectId);
    const lifecycle = new LifecycleCoordinator(f.db, {
      context: async () => ({ context: [] }),
      conflicts: async () => ({
        conflicts: [],
        resync_required: true,
        source_context_access: 'withheld_by_authorization_check',
        source_context_freshness: 'stale',
        shared_context_delivery: 'updating',
      }),
      publish: async () => {
        throw Error('This test must not publish');
      },
    });
    const id = randomUUID();
    await lifecycle.hook(p, {
      event: 'prompt',
      harness: 'claude',
      client_session_id: id,
      prompt: 'Review a component contract',
      paths: [],
    });
    const result = await lifecycle.hook(p, {
      event: 'before_edit',
      harness: 'claude',
      client_session_id: id,
      paths: ['src/component.ts'],
    });
    const output = (result.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(output).toContain('changed during this check');
    expect(output).toContain('withheld');
    expect(output).toContain('freshness is stale');
    expect(output).toContain('delivery is updating');
    expect(output).not.toContain('Overlapping work');
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(2000);
  } finally {
    await f.db.close();
  }
});
