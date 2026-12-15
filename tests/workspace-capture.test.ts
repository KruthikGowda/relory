import { test, expect, afterAll, beforeAll } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { workspaceBaseline, workspaceExportEvidence } from '../scripts/workspace-capture.js';
let root: string;
const run = promisify(execFile);
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'relory-workspace-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
async function repository() {
  const dir = await mkdtemp(join(root, 'repo-'));
  await run('git', ['init', '--quiet', dir]);
  await writeFile(join(dir, 'initial.ts'), 'export interface Existing { stable: true }\n');
  await run('git', ['-c', 'core.hooksPath=/dev/null', 'add', '.'], { cwd: dir });
  await run(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'fixture',
    ],
    { cwd: dir },
  );
  return dir;
}
const source =
  '// Four attempts, 125 ms base delay, full jitter, no 401/403 retry, stable per-operation idempotency, terminal AbortError.\nexport interface QuietRetryPolicy { maxAttempts: 4; baseDelayMs: 125; }\nexport function retryQuiet(input: QuietRetryPolicy): Promise<string> { return Promise.resolve(String(input.maxAttempts)); }\n';
test('unchanged dirty files are excluded, newly written declarations and compact public implementations are captured', async () => {
  const cwd = await repository();
  await writeFile(join(cwd, 'initial.ts'), 'export interface UserDirty { preserve: true }\n');
  const base = await workspaceBaseline(cwd);
  expect(base?.failed).not.toBe(true);
  await writeFile(join(cwd, 'new-contract.ts'), source);
  const result = await workspaceExportEvidence(cwd, base);
  expect(result.map((item) => item.content).join('\n')).toContain(source.trim());
  expect(result.map((item) => item.content).join('\n')).not.toContain('UserDirty');
  expect(result.map((item) => item.content).join('\n')).toContain(
    'stable per-operation idempotency',
  );
  expect(result).toContainEqual(
    expect.objectContaining({ path: 'new-contract.ts', cue: 'api_contract' }),
  );
});
test('new decision documents and arrow API declarations are captured without a model-side save', async () => {
  const cwd = await repository(),
    base = await workspaceBaseline(cwd);
  await mkdir(join(cwd, 'docs'));
  await writeFile(
    join(cwd, 'docs', 'decision.md'),
    'Use a shared library with a stable public interface.\n',
  );
  await writeFile(
    join(cwd, 'new-api.ts'),
    'export const retryQuiet = (input: string): string => input.trim();\n',
  );
  const result = await workspaceExportEvidence(cwd, base);
  expect(result.map((item) => item.content).join('\n')).toContain('shared library');
  expect(result.map((item) => item.content).join('\n')).toContain(
    'retryQuiet = (input: string): string => input.trim()',
  );
});
test('source changes after a commit and deletions are observed without changing the repository', async () => {
  const cwd = await repository(),
    base = await workspaceBaseline(cwd);
  await writeFile(join(cwd, 'initial.ts'), 'export interface Updated { attempts: 4 }\n');
  await run('git', ['add', '.'], { cwd });
  await run(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'next fixture',
    ],
    { cwd },
  );
  expect(
    (await workspaceExportEvidence(cwd, base)).map((item) => item.content).join('\n'),
  ).toContain('Updated');
  const newer = await workspaceBaseline(cwd);
  await rm(join(cwd, 'initial.ts'));
  expect(
    (await workspaceExportEvidence(cwd, newer)).map((item) => item.content).join('\n'),
  ).toContain('source removed');
});
test('symlinks and invalid syntax cannot become partial or external source evidence', async () => {
  const cwd = await repository(),
    base = await workspaceBaseline(cwd);
  await writeFile(join(root, 'outside.ts'), 'export interface Outside { private: true }');
  await symlink(join(root, 'outside.ts'), join(cwd, 'external.ts'));
  await expect(workspaceExportEvidence(cwd, base)).rejects.toThrow();
  await rm(join(cwd, 'external.ts'));
  await writeFile(join(cwd, 'broken.ts'), 'export interface Broken {');
  await expect(workspaceExportEvidence(cwd, base)).rejects.toThrow('syntax');
});
test('a failed baseline cannot cause old dirty work to be imported as new work', async () => {
  const cwd = await repository(),
    base = await workspaceBaseline(cwd);
  expect(base).toBeDefined();
  await expect(workspaceExportEvidence(cwd, { ...base!, failed: true })).rejects.toThrow(
    'snapshot unavailable',
  );
});
