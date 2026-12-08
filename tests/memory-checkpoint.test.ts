import { afterAll, beforeAll, expect, test } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  checkpointPayload,
  noNewMemoryMarker,
  sendCheckpoint,
} from '../scripts/memory-checkpoint.js';
const reviewed = `${noNewMemoryMarker} [review:012345abcdef]`;
const input = (message: string, extra: object = {}) =>
  JSON.stringify({
    hook_event_name: 'Stop',
    session_id: 'session-checkpoint-001',
    stop_hook_active: false,
    last_assistant_message: message,
    transcript_path: '/never/read/private-transcript.jsonl',
    ...extra,
  });
test('local extraction transmits only a typed review acknowledgement and never reply/transcript content', () => {
  const payload = checkpointPayload(input(`PRIVATE_REPLY_CANARY\n${reviewed}`), 'claude');
  expect(payload).toEqual({
    event: 'stop',
    harness: 'claude',
    client_session_id: 'session-checkpoint-001',
    stop_hook_active: false,
    review_ack: 'nothing_new',
    review_id: '012345abcdef',
    paths: [],
  });
  expect(JSON.stringify(payload)).not.toMatch(/PRIVATE_REPLY|transcript|last_assistant/);
  for (const message of [
    'Done without review',
    noNewMemoryMarker,
    `> ${reviewed}`,
    `"${reviewed}"`,
    `\`\`\`\n${reviewed}`,
    `\`\`\`\`\n\`\`\`\n${reviewed}`,
    `${reviewed}\nMore work remains`,
  ])
    expect(checkpointPayload(input(message), 'codex').review_ack).toBeUndefined();
  expect(() => checkpointPayload(input('x'.repeat(129 * 1024)), 'claude')).toThrow();
  expect(() =>
    checkpointPayload(input(noNewMemoryMarker, { hook_event_name: 'PreToolUse' }), 'codex'),
  ).toThrow();
});
test('a plain final review suffix can follow the answer on one line, without accepting quoted or unfinished reviews', () => {
  expect(
    checkpointPayload(input('Use `label.trim()` to trim outer whitespace. ' + reviewed), 'pi')
      .review_ack,
  ).toBe('nothing_new');
  for (const text of [
    '> Answer. ' + reviewed,
    '    ' + reviewed,
    '\t' + reviewed,
    '- > ' + reviewed,
    '1. > ' + reviewed,
    'Example `' + reviewed,
    'Example ``' + reviewed,
    'Answer ' + reviewed + '\nMore work remains',
    '"' + reviewed + '"',
  ])
    expect(checkpointPayload(input(text), 'codex').review_ack).toBeUndefined();
});
let directory: string, credential: string, server: ReturnType<typeof createServer>, url: string;
const captured: string[] = [];
let mode: 'ok' | 'redirect' | 'reject' | 'slow' | 'oversized' | 'malformed' = 'ok';
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'relory-checkpoint-'));
  await chmod(directory, 0o700);
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    captured.push(Buffer.concat(chunks).toString('utf8'));
    if (mode === 'redirect') {
      res.writeHead(302, { location: 'https://example.invalid/unapproved' });
      res.end();
      return;
    }
    if (mode === 'reject') {
      res.writeHead(401);
      res.end('PRIVATE_SERVER_ERROR_CANARY');
      return;
    }
    if (mode === 'slow') await new Promise((r) => setTimeout(r, 1200));
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'oversized') {
      res.end('x'.repeat(9000));
      return;
    }
    if (mode === 'malformed') {
      res.end('PRIVATE_MALFORMED_REPLY_CANARY');
      return;
    }
    res.end(
      JSON.stringify({ status: 'ok', schema_version: 1, memory_review_status: 'agent_reported' }),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('Missing test address');
  const project = randomUUID();
  url = `http://127.0.0.1:${addr.port}/mcp/projects/${project}`;
  credential = join(directory, 'credential.json');
  await writeFile(
    credential,
    JSON.stringify({
      mcp_url: url,
      project_id: project,
      token: `ctx_${'a'.repeat(43)}`,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    }),
    { mode: 0o600 },
  );
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await rm(directory, { recursive: true, force: true });
});
test('local checkpoint uses private credentials, rejects redirects/errors and does not export raw messages', async () => {
  mode = 'ok';
  expect(
    await sendCheckpoint(input(`PRIVATE_REPLY_CANARY\n${reviewed}`), 'codex', credential),
  ).toEqual({});
  expect(captured.at(-1)).not.toMatch(/PRIVATE_REPLY|transcript|last_assistant/);
  expect(JSON.parse(captured.at(-1)!)).toMatchObject({ review_ack: 'nothing_new' });
  mode = 'redirect';
  expect(await sendCheckpoint(input(reviewed), 'codex', credential)).toHaveProperty(
    'systemMessage',
  );
  mode = 'reject';
  const rejected = await sendCheckpoint(input(reviewed), 'codex', credential);
  expect(JSON.stringify(rejected)).not.toContain('PRIVATE_SERVER_ERROR_CANARY');
  await chmod(credential, 0o644);
  const before = captured.length;
  expect(await sendCheckpoint(input(reviewed), 'codex', credential)).toHaveProperty(
    'systemMessage',
  );
  expect(captured).toHaveLength(before);
});
test('slow, oversized and malformed checkpoints stay visibly unconfirmed within the native deadline', async () => {
  await chmod(credential, 0o600);
  for (const failure of ['slow', 'oversized', 'malformed'] as const) {
    mode = failure;
    const start = performance.now();
    const result = await sendCheckpoint(input(reviewed), 'claude', credential);
    expect(result.systemMessage).toContain('unconfirmed');
    expect(result).not.toHaveProperty('decision');
    expect(JSON.stringify(result)).not.toContain('PRIVATE_MALFORMED');
    expect(performance.now() - start).toBeLessThan(2000);
  }
});
