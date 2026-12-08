import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('standalone OpenCode context guard bundle', () => {
  it('scans every current tool through the alternate harness name form', () => {
    const secret = `ghp_${'g'.repeat(36)}`;
    const bundleUrl = pathToFileURL(resolve('examples/hooks/opencode-context-guard.js')).href;
    const script = `
      import guard from ${JSON.stringify(bundleUrl)};
      const before = (await guard({}))['tool.execute.before'];
      const names = [
        'context_hook', 'complete_task', 'explore_context', 'feedback_context', 'start_task', 'get_context', 'search_context', 'read_context', 'propose_context',
        'get_changes', 'manage_work', 'check_conflicts', 'pre_edit_check', 'review_context', 'review_queue'
      ];
      const checked = [];
      for (const namespace of ['organization_context', 'relory', 'relory_project']) for (const name of names) {
        const server = name.startsWith('review_') ? namespace + '_review' : namespace;
        try {
          await before({ tool: server + '_' + name }, { args: { query: ${JSON.stringify(`find ${secret}`)} } });
          checked.push(false);
        } catch { checked.push(true); }
      }
      process.stdout.write(JSON.stringify({ names, checked }));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: tmpdir(),
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const output = JSON.parse(result.stdout) as { names: string[]; checked: boolean[] };
    expect(output.names).toHaveLength(15);
    expect(output.checked).toEqual(Array(45).fill(true));
    expect(result.stdout).not.toContain(secret);
  });

  it('blocks unsafe contributor and reviewer calls before execution without echoing secrets', () => {
    const secret = `ghp_${'h'.repeat(36)}`;
    const bundleUrl = pathToFileURL(resolve('examples/hooks/opencode-context-guard.js')).href;
    const script = `
      import guard from ${JSON.stringify(bundleUrl)};
      const hooks = await guard({});
      const before = hooks['tool.execute.before'];
      const safe = await before(
        { tool: 'organization_context_search_context' },
        { args: { query: 'refund API contract' } }
      );
      let blocked = '';
      try {
        await before(
          { tool: 'organization_context_search_context' },
          { args: { query: ${JSON.stringify(`find ${secret}`)} } }
        );
      } catch (error) { blocked = error.message; }
      let blockedReviewer = '';
      try {
        await before(
          { tool: 'organization_context_review_review_queue' },
          { args: { cursor: ${JSON.stringify(`find ${secret}`)} } }
        );
      } catch (error) { blockedReviewer = error.message; }
      let blockedStartTask = '';
      try {
        await before(
          { tool: 'organization_context_start_task' },
          { args: { query: ${JSON.stringify(`find ${secret}`)} } }
        );
      } catch (error) { blockedStartTask = error.message; }
      let blockedPreEditCheck = '';
      try {
        await before(
          { tool: 'organization_context_pre_edit_check' },
          { args: { paths: ['src/index.ts'], extra: ${JSON.stringify(`find ${secret}`)} } }
        );
      } catch (error) { blockedPreEditCheck = error.message; }
      const unrelated = await before(
        { tool: 'slack_search_messages' },
        { args: { query: ${JSON.stringify(`find ${secret}`)} } }
      );
      process.stdout.write(JSON.stringify({ safe: safe ?? null, blocked, blockedReviewer, blockedStartTask, blockedPreEditCheck, unrelated: unrelated ?? null }));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: tmpdir(),
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Relory call blocked by the local safety scan.');
    expect(result.stdout.match(/Relory call blocked by the local safety scan/g)).toHaveLength(4);
    expect(result.stdout).toContain('"safe":null');
    expect(result.stdout).toContain('"unrelated":null');
    expect(result.stdout).not.toContain(secret);
  });
});
