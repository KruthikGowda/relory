import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { extractFieldEvidence } from '../scripts/local-field-evidence.js';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from './helpers.js';

const run = promisify(execFile);

test('reviewed local evidence can be read by an authorized peer and withdrawn', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'relory-evidence-sharing-')));
  const f = await fixture();
  const app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3000', rateLimit: 10000 });
  try {
    const git = (...args: string[]) =>
      run('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root });
    await git('init', '-q');
    await writeFile(join(root, 'contract.ts'), 'export interface Config { webhook: string }\n');
    await writeFile(join(root, 'query.ts'), 'export function useConfig() {}\n');
    await writeFile(
      join(root, 'view.ts'),
      "import type { Config } from './contract.js';\n" +
        "import { useConfig } from './query.js';\n" +
        'export function show(value: Config) { useConfig(); return value.webhook }\n',
    );
    await git('add', 'contract.ts', 'query.ts', 'view.ts');
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'Fixture',
    );
    const result = await extractFieldEvidence({
      root,
      revision: 'HEAD',
      field: { file: 'contract.ts', owner: 'Config', name: 'webhook' },
      hook: { file: 'query.ts', name: 'useConfig' },
    });
    expect(result.witnesses).toHaveLength(2);
    expect(result.coverage.complete).toBe(false);
    const writer = await f.session(f.project, [
      'context:read',
      'context:publish',
      'context:review',
    ]);
    const peer = await f.session(f.project, ['context:read']);
    const unrelated = await f.session(f.unrelated, ['context:read']);
    const call = (session: typeof writer, name: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: '/v1/projects/' + session.projectId + '/' + name,
        headers: { host: '127.0.0.1:3000', authorization: 'Bearer ' + session.token },
        payload,
      });
    const body = [
      'Local evidence at commit ' + result.commit + '. Coverage is partial.',
      ...result.witnesses.map((item) => item.symbol + ' at ' + item.file + ' line ' + item.line),
    ].join('\n');
    const proposal = await call(writer, 'propose_context', {
      idempotency_key: randomUUID(),
      kind: 'convention',
      title: 'Webhook field references',
      paths: [...new Set(result.witnesses.map((item) => item.file))],
      content: body,
    });
    expect(proposal.statusCode).toBe(200);
    const { id, version } = proposal.json();
    const review = await call(writer, 'review_context', {
      id,
      expected_version: version,
      state: 'accepted',
    });
    expect(review.statusCode).toBe(200);
    const read = await call(peer, 'read_context', { id });
    expect(read.statusCode).toBe(200);
    expect(read.json().content).toBe(body);
    expect(read.body).not.toContain('return value.webhook');
    expect((await call(unrelated, 'read_context', { id })).statusCode).toBe(404);
    const revoke = await call(writer, 'review_context', {
      id,
      expected_version: review.json().version,
      state: 'revoked',
    });
    expect(revoke.statusCode).toBe(200);
    expect((await call(peer, 'read_context', { id })).statusCode).toBe(404);
  } finally {
    await app.close();
    await f.db.close();
    await rm(root, { recursive: true });
  }
});
