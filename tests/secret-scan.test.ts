import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { scanSecretFiles } from '../scripts/secret-scan.js';

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

it('detects a credential without returning its value and accepts clean files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'context-secret-scan-'));
  temporaryDirectories.push(directory);
  const clean = join(directory, 'clean.txt');
  const canary = ['xoxb-', '000000000000-000000000000-000000000000000000000000'].join('');
  const exposed = join(directory, 'exposed.txt');
  await writeFile(clean, 'A harmless project note.\n');
  await writeFile(exposed, `test configuration: ${canary}\n`);

  expect(await scanSecretFiles([clean])).toEqual([]);
  const findings = await scanSecretFiles([exposed]);
  expect(findings).toHaveLength(1);
  expect(findings[0]?.ruleId).toBe('@secretlint/secretlint-rule-slack');
  expect(JSON.stringify(findings)).not.toContain(canary);
});

it('keeps matched values out of CLI output and refuses repository symlinks', async () => {
  const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const script = fileURLToPath(new URL('../scripts/secret-scan.ts', import.meta.url));
  const fixtureName = `.secret-scan-fixture-${process.pid}.txt`;
  const fixturePath = join(repository, fixtureName);
  const canary = ['xoxb-', '111111111111-222222222222-333333333333333333333333'].join('');
  try {
    await writeFile(fixturePath, canary);
    const detected = spawnSync(process.execPath, ['--import', 'tsx', script], {
      cwd: repository,
      encoding: 'utf8',
    });
    expect(detected.status).toBe(1);
    expect(`${detected.stdout}${detected.stderr}`).not.toContain(canary);
    expect(detected.stderr).toContain('rule-slack');
  } finally {
    await rm(fixturePath, { force: true });
  }

  const outside = await mkdtemp(join(tmpdir(), 'context-secret-scan-link-'));
  temporaryDirectories.push(outside);
  const linkPath = join(repository, `.secret-scan-link-${process.pid}`);
  try {
    await writeFile(join(outside, 'target.txt'), 'not read through a repository link');
    await symlink(join(outside, 'target.txt'), linkPath);
    const rejected = spawnSync(process.execPath, ['--import', 'tsx', script], {
      cwd: repository,
      encoding: 'utf8',
    });
    expect(rejected.status).toBe(1);
    expect(`${rejected.stdout}${rejected.stderr}`).toContain('could not safely enumerate');
  } finally {
    await rm(linkPath, { force: true });
  }
});
