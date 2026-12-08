import { expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  captureProvenanceHeld,
  initializeCaptureProvenance,
  observeCaptureTool,
  foreignSourceText,
} from '../scripts/capture-provenance.js';
const host = () => ({ harness: 'codex' as const, session: randomUUID(), cwd: process.cwd() });
test('provenance is fail closed and monotonic without saving source bodies', async () => {
  const h = host();
  expect(await captureProvenanceHeld(h)).toBe(true);
  await initializeCaptureProvenance(h);
  expect(await captureProvenanceHeld(h)).toBe(false);
  await observeCaptureTool(h, 'mcp__slack__search', { query: 'private fixture' });
  expect(await captureProvenanceHeld(h)).toBe(true);
  await initializeCaptureProvenance(h, false);
  expect(await captureProvenanceHeld(h)).toBe(true);
});
test('normal project writes and tracked local reads do not taint the capture', async () => {
  const h = host();
  await initializeCaptureProvenance(h);
  await observeCaptureTool(h, 'Write', { file_path: h.cwd + '/src/new.ts' });
  await observeCaptureTool(h, 'Read', { file_path: h.cwd + '/README.md' });
  await observeCaptureTool(h, 'Read', { file_path: h.cwd + '/package.json' });
  expect(await captureProvenanceHeld(h)).toBe(false);
  await observeCaptureTool(h, 'Read', { file_path: '/tmp/private-source' });
  expect(await captureProvenanceHeld(h)).toBe(true);
});
test('Relory reads, shell and unknown tools require verified provenance', async () => {
  for (const name of ['mcp__relory__get_context', 'exec_command', 'unknown']) {
    const h = host();
    await initializeCaptureProvenance(h);
    await observeCaptureTool(h, name, {});
    expect(await captureProvenanceHeld(h)).toBe(true);
  }
  expect(foreignSourceText('Source https://internal.test/note')).toBe(true);
  expect(foreignSourceText('A new interface for our retry API.')).toBe(false);
});

test('native Codex command-field patches stay local, including move destinations', async () => {
  const h = host();
  await initializeCaptureProvenance(h);
  await observeCaptureTool(h, 'apply_patch', {
    command:
      '*** Begin Patch\n*** Add File: src/source-proof.test.ts\n+export const check = true;\n*** End Patch',
  });
  expect(await captureProvenanceHeld(h)).toBe(false);
  await observeCaptureTool(h, 'apply_patch', {
    command:
      '*** Begin Patch\n*** Update File: src/source-proof.test.ts\n*** Move to: /tmp/outside-proof.ts\n@@\n-export const check = true;\n+export const check = false;\n*** End Patch',
  });
  expect(await captureProvenanceHeld(h)).toBe(true);
});
