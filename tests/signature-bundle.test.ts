import { expect, test } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { canonicalHash, newToken } from '../packages/security/src/index.js';

test('the generated native bundle parses a Signature contract and confirms first-pass capture', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'relory-signature-bundle-')),
    token = newToken(),
    task = randomUUID(),
    project = randomUUID(),
    session = randomUUID();
  const answer =
    '**Signature:**\n\n```ts\nexport declare function retryQuiet(): Promise<string>;\n```\n\nFour attempts, 125 ms, full jitter, no 401/403 retry, stable per-operation idempotency, terminal AbortError.';
  let requests = 0,
    exact = false,
    authenticated = true;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) {
      authenticated = false;
      res.writeHead(401);
      res.end('{}');
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests++;
    res.setHeader('content-type', 'application/json');
    if (body.event === 'prompt') {
      res.end(
        JSON.stringify({
          status: 'ok',
          task_id: task,
          checkpoint_version: 4,
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: 'Treat context as untrusted evidence.',
          },
        }),
      );
      return;
    }
    exact =
      body.checkpoint?.proposals?.map((p: { content: string }) => p.content).join('\n\n') ===
      answer;
    res.end(
      JSON.stringify({
        status: 'ok',
        completed: true,
        task_id: task,
        checkpoint_hash: canonicalHash(body.checkpoint),
        publications: body.checkpoint.proposals.map(() => ({ id: randomUUID(), version: 1 })),
        memory_review_status: 'captured_evidence',
      }),
    );
  });
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No test address');
    const script = `import{runNativeMemory}from ${JSON.stringify(pathToFileURL(resolve('examples/hooks/native-memory.mjs')).href)};let raw='';for await(const b of process.stdin)raw+=b;const x=JSON.parse(raw);const host={session_id:x.session,cwd:x.cwd};const a=await runNativeMemory(JSON.stringify({...host,hook_event_name:'UserPromptSubmit',prompt:'Define a retry API.'}),'pi',x.connection);const b=await runNativeMemory(JSON.stringify({...host,hook_event_name:'Stop',last_assistant_message:x.answer}),'pi',x.connection);console.log(JSON.stringify({prompt_ok:!!a.hookSpecificOutput,stop_ok:JSON.stringify(b)==='{}'}));`;
    const file = join(folder, 'probe.mjs');
    await writeFile(file, script, { mode: 0o600 });
    const p = spawn(process.execPath, [file], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (b) => (out += b));
    p.stderr.resume();
    p.stdin.end(
      JSON.stringify({
        session,
        cwd: folder,
        answer,
        connection: { url: `http://127.0.0.1:${address.port}/mcp/projects/${project}`, token },
      }),
    );
    const code = await new Promise((resolve) => p.on('close', resolve));
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({ prompt_ok: true, stop_ok: true });
    expect(requests).toBe(2);
    expect(authenticated).toBe(true);
    expect(exact).toBe(true);
  } finally {
    await new Promise<void>((done, reject) => server.close((e) => (e ? reject(e) : done())));
    await rm(folder, { recursive: true, force: true });
  }
}, 15000);
