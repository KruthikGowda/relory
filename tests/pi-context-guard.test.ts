import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('standalone Pi context guard bundle', () => {
  it('loads outside the repository and blocks secret proposals without echoing them', () => {
    const secret = `ghp_${'e'.repeat(36)}`;
    const bundleUrl = pathToFileURL(resolve('examples/hooks/pi-context-guard.mjs')).href;
    const script = `
      import extension from ${JSON.stringify(bundleUrl)};
      let onToolCall;
      extension({ on: (_event, callback) => { onToolCall = callback; } });
      const safe = await onToolCall({
        toolName: 'mcp__organization_context__propose_context',
        input: { kind: 'decision', title: 'A safe decision', content: 'Use the typed client.' }
      });
      const blocked = await onToolCall({
        toolName: 'mcp__organization_context__propose_context',
        input: { kind: 'decision', title: 'A proposal', content: ${JSON.stringify(`token: ${secret}`)} }
      });
      const blockedQuery = await onToolCall({
        toolName: 'mcp__organization_context__search_context',
        input: { query: ${JSON.stringify(`find ${secret}`)} }
      });
      const blockedReviewerQuery = await onToolCall({
        toolName: 'mcp__organization_context_review__review_queue',
        input: { cursor: ${JSON.stringify(`find ${secret}`)} }
      });
      const blockedHyphenatedReviewerQuery = await onToolCall({
        toolName: 'mcp__organization-context-review__review_queue',
        input: { cursor: ${JSON.stringify(`find ${secret}`)} }
      });
      const branded = await onToolCall({ toolName: 'mcp__relory-review__review_queue', input: { cursor: ${JSON.stringify(`find ${secret}`)} } });
      const unrelated = await onToolCall({ toolName: 'mcp__slack__search_messages', input: { query: ${JSON.stringify(`find ${secret}`)} } });
      process.stdout.write(JSON.stringify({ safe: safe ?? null, blocked, blockedQuery, blockedReviewerQuery, blockedHyphenatedReviewerQuery, branded, unrelated: unrelated ?? null }));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: tmpdir(),
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('"safe":null');
    expect(result.stdout).toContain('"block":true');
    expect(result.stdout.match(/"block":true/g)).toHaveLength(5);
    expect(result.stdout).toContain('"unrelated":null');
    expect(result.stdout).not.toContain(secret);
  });
});
