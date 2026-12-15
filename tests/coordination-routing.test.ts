import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { ContextService } from '../packages/application/src/index.js';
import { contextHookSchema } from '../packages/domain/src/index.js';
import { assertSafe, newToken, tokenDigest } from '../packages/security/src/index.js';

let f: Awaited<ReturnType<typeof fixture>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let token: string;
const host = '127.0.0.1:3194';
const logs: string[] = [];

beforeAll(async () => {
  f = await fixture();
  const service = new ContextService(f.db);
  for (const project of [f.unrelated, f.foreign]) {
    const session = await f.session(project);
    const principal = await service.authenticate('Bearer ' + session.token, project);
    await service.contextHook(
      principal,
      contextHookSchema.parse({
        event: 'prompt',
        harness: 'claude',
        client_session_id: randomUUID(),
        prompt: 'Unannounced work isolated in another project',
      }),
    );
  }
  for (const [id, name] of [
    [f.project, 'PORTAL'],
    [f.consumer, 'ExamplePartner'],
  ])
    await f.owner.query('UPDATE app.projects SET name=$2 WHERE id=$1', [id, name]);
  await f.owner.query(
    "INSERT INTO app.organization_memberships VALUES($1,$2,'maintainer',true,false)",
    [f.org, f.subject],
  );
  token = newToken();
  await f.owner.query(
    `INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at)
     VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour')`,
    [randomUUID(), f.org, f.subject, tokenDigest(token), ['context:read', 'work:write']],
  );
  app = await buildApp({
    db: f.db,
    publicUrl: `http://${host}`,
    rateLimit: 10000,
    logger: true,
    logStream: { write: (line) => logs.push(line) },
  });
});
afterAll(async () => {
  await app?.close();
  await f?.db.close();
});

const rpc = async (
  harness: string,
  method: string,
  params: object,
  bearer = token,
  split = true,
) => {
  const response = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      host,
      authorization: `Bearer ${bearer}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'x-relory-harness': harness,
      'x-relory-checkpoint': '4',
      'x-relory-capture': '1',
      ...(split ? { 'x-relory-tools': 'split' } : {}),
    },
    payload: { jsonrpc: '2.0', id: 1, method, params },
  });
  return { http: response.statusCode, result: response.json().result };
};
const invoke = async (harness: string, name: string, input: object) => {
  const response = await rpc(harness, 'tools/call', { name, arguments: input });
  expect(response.http).toBe(200);
  return { ...response.result, data: JSON.parse(response.result.content[0].text) };
};

for (const project of ['PORTAL', 'ExamplePartner'])
  for (const harness of ['claude', 'codex', 'pi'])
    test(`${harness} in ${project} can route an advisory check without losing isolation or peer protection`, async () => {
      const workspace = `/work/${project}`;
      const hostId = randomUUID(),
        peerId = randomUUID();
      const hook = (client: string, event: string, extra = {}) =>
        invoke(harness, 'context_hook', {
          harness,
          client_session_id: client,
          workspace,
          event,
          ...extra,
        });
      await hook(hostId, 'prompt', { prompt: 'Qualify independent routing fixture' });
      const own = (
        await f.owner.query('SELECT id,lease_id FROM app.lifecycle_tasks WHERE client_key=$1', [
          tokenDigest(`${harness}:${hostId}`),
        ])
      ).rows[0]!;
      const solo = await hook(hostId, 'before_edit');
      expect(solo.data.hookSpecificOutput).toBeUndefined();
      const isolated = await invoke(harness, 'context', {
        operation: 'check_conflicts',
        input: { project, paths: ['src/routing.ts'] },
      });
      expect(isolated.data.coordination_status).toBe('no_reported_overlap');
      expect(isolated.data.unannounced_peers).toBe(false);
      await hook(peerId, 'prompt', { prompt: 'Qualify a separate peer routing fixture' });
      const peer = (
        await f.owner.query('SELECT id,lease_id FROM app.lifecycle_tasks WHERE client_key=$1', [
          tokenDigest(`${harness}:${peerId}`),
        ])
      ).rows[0]!;
      try {
        const advice = (await hook(hostId, 'before_edit')).data;
        const text = advice.hookSpecificOutput.additionalContext;
        expect(advice.decision).toBeUndefined();
        expect(text).toContain('Possible parallel work');
        expect(text).toContain('not confirmed file overlap');
        expect(text).toContain('context_action with operation:"pre_edit_check"');
        expect(text).toContain(`task_id:"${String(own.id)}"`);
        expect(text).toContain('not a separate tool');
        expect(text).toContain('before more edits or finalizing');
        expect(text).toContain('report no verdict, never claim clear');
        expect(text).toContain('continue only independent work');
        expect(text).toContain('Preserve peer edits; respect authorization and host denials');
        await assertSafe({ content: text });
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2000);
        const tools = (await rpc(harness, 'tools/list', {})).result.tools;
        expect(tools.map((t: { name: string }) => t.name)).toEqual(['context', 'context_action']);
        const action = tools.find((t: { name: string }) => t.name === 'context_action');
        expect(action.description).toContain('pre_edit_check {task_id,paths}');
        expect(action.description).not.toContain('only for an explicit early peer need');
        expect(action.annotations.readOnlyHint).toBe(false);
        const combined = (await rpc(harness, 'tools/list', {}, token, false)).result.tools;
        expect(combined.map((t: { name: string }) => t.name)).toEqual(['context_action']);
        expect(combined[0].description).toContain('pre_edit_check {task_id,paths}');
        const describe = await invoke(harness, 'context_action', {
          operation: 'pre_edit_check',
          describe: true,
        });
        expect(describe.isError).not.toBe(true);
        expect(describe.data.inputSchema.required).toEqual(['paths']);
        const path = `src/${harness}-routing.ts`;
        const check = (task: unknown, projectHint?: string) =>
          invoke(harness, 'context_action', {
            operation: 'pre_edit_check',
            input: {
              task_id: task,
              paths: [path],
              ...(projectHint ? { project: projectHint } : {}),
            },
          });
        const checked = await check(own.id);
        expect(checked.isError).not.toBe(true);
        expect(checked.data.conflicts).toEqual([]);
        expect(checked.data.coordination_status).toBe('unknown');
        expect(checked.data.unannounced_peers).toBe(true);
        expect(checked.data.hookSpecificOutput.additionalContext).toContain('not clearance');
        const combinedCheck = await rpc(
          harness,
          'tools/call',
          {
            name: 'context_action',
            arguments: { operation: 'pre_edit_check', input: { task_id: own.id, paths: [path] } },
          },
          token,
          false,
        );
        expect(combinedCheck.result.isError).not.toBe(true);
        expect(
          (await f.owner.query('SELECT paths FROM app.work_leases WHERE id=$1', [own.lease_id]))
            .rows[0]?.paths,
        ).toEqual([path]);
        const wrongProject = await check(
          own.id,
          project === 'PORTAL' ? 'ExamplePartner' : 'PORTAL',
        );
        expect(wrongProject.isError).toBe(true);
        const readTool = await invoke(harness, 'context', {
          operation: 'pre_edit_check',
          input: { task_id: own.id, paths: [path] },
        });
        expect(readTool.isError).toBe(true);
        await check(peer.id);
        expect((await check(own.id)).data.coordination_status).toBe('overlap_detected');
        const overlap = (await hook(hostId, 'before_edit')).data;
        expect(overlap.hookSpecificOutput.additionalContext).toContain('Overlapping work');
        expect(overlap.hookSpecificOutput.additionalContext).not.toContain(
          'Possible parallel work',
        );
        // A completed lease must stop generating phantom parallel-work advice.
        await f.owner.query(
          'UPDATE app.work_leases SET finished_at=clock_timestamp() WHERE id=$1',
          [peer.lease_id],
        );
        expect((await hook(hostId, 'before_edit')).data.hookSpecificOutput).toBeUndefined();
        expect((await check(own.id)).data.coordination_status).toBe('no_reported_overlap');
        const traversal = await invoke(harness, 'context_action', {
          operation: 'pre_edit_check',
          input: { task_id: own.id, paths: ['../outside.ts'] },
        });
        expect(traversal.isError).toBe(true);
        expect((await rpc(harness, 'tools/list', {}, newToken())).http).toBe(401);
        expect(logs.join('')).not.toContain(token);
        expect(logs.join('')).not.toContain(path);
      } finally {
        await f.owner.query(
          'UPDATE app.work_leases SET finished_at=clock_timestamp() WHERE id=ANY($1::uuid[])',
          [[own.lease_id, peer.lease_id]],
        );
      }
    });
