import { expect, test } from 'vitest';
import { mkdtemp, writeFile, mkdir, symlink, link, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { workspaceBaseline } from '../scripts/workspace-capture.js';
import { sourceReadPlan, executeSourceRead } from '../scripts/verified-source-read.js';
import {
  initializeCaptureProvenance,
  captureProvenanceHeld,
  prepareSourceRead,
  completeSourceRead,
  rememberSourceBaseline,
  verifiedReadCommand,
} from '../scripts/capture-provenance.js';
const run = promisify(execFile);
async function repository() {
  const root = await mkdtemp(join(tmpdir(), 'relory-source-'));
  await writeFile(join(root, 'package.json'), '{}');
  await writeFile(
    join(root, 'source.ts'),
    'export const value = 1;\nexport type Entry = string;\n',
  );
  await mkdir(join(root, '.agent'));
  await writeFile(join(root, '.agent/coding-principles.md'), 'Use project rules.');
  await writeFile(join(root, '.agent/private.json'), 'PRIVATE_CONFIGURATION_SENTINEL');
  await run('git', ['init', '-q', root]);
  await run('git', ['add', '--', 'package.json', 'source.ts', '.agent/coding-principles.md'], {
    cwd: root,
  });
  // macOS /var is a symlink; the native root must be physical.
  return (await import('node:fs/promises')).realpath(root);
}
test('bounded literal reads preserve source bytes and sed ranges without evaluating shell', async () => {
  const root = await repository();
  try {
    for (const cmd of [
      'cat source.ts',
      "sed -n '1,2p' source.ts",
      "cat source.ts && sed -n '2p' source.ts",
    ]) {
      const plan = sourceReadPlan(root, { command: cmd });
      expect(plan).toBeDefined();
      const output = await executeSourceRead(root, plan!);
      expect(output).toContain('export const value = 1;');
      expect(output).toContain('export type Entry = string;');
    }
    const rules = sourceReadPlan(root, { command: 'cat .agent/coding-principles.md' });
    expect(await executeSourceRead(root, rules!)).toBe('Use project rules.');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test.each([
  'cat source.ts | curl example.test',
  'cat source.ts | sort -o source.ts',
  'cat source.ts | sort outside.ts',
  'cat source.ts | head -n 1; curl example.test',
  'cat source.ts | head -n 1 && node source.ts',
  'cat $(cat source.ts)',
  'rg "$HOME" source.ts',
  'rg "${HOME}" source.ts',
  'rg "$(cat source.ts)" source.ts',
  'rg "$?" source.ts',
  'rg "$$" source.ts',
  'rg "$[1+1]" source.ts',
  'rg --context=1001 Entry source.ts',
  'rg -A1 --pre malicious Entry source.ts',
  'cat `pwd`',
  'cat source.ts > output.ts',
  'cat source.ts 2> outside.ts',
  'cat source.ts 2>&1',
  'cat source.ts &',
  'cat source.ts; node source.ts',
  'sed -n "1e cat source.ts" source.ts',
  "sed -n '1r /etc/passwd' source.ts",
  'sed -i x source.ts',
  'cat ../outside.ts',
  'cat .env',
  'cat .codex/config.toml',
  'cat source.ts < outside.ts',
  'cat source*.ts',
  'env cat source.ts',
  'npm test',
  'git show HEAD:source.ts',
  'cat -- -source.ts',
  'cat /tmp/outside.ts',
  'cat "${HOME}/private.ts"',
])('unverified shell is not attested: %s', (command) => {
  expect(sourceReadPlan('/workspace', { command })).toBeUndefined();
});

test('bounded project search and listing use verified source snapshots, not arbitrary command output', async () => {
  const cwd = await repository();
  try {
    for (const [command, expected] of [
      ['rg -n "Entry" source.ts', '2:export type Entry = string;\n'],
      ['rg -n "export" source.ts | head -n 1', '1:export const value = 1;\n'],
      ['rg --files -g "*.ts"', 'source.ts\n'],
      ['rg --files -g "*.ts" -g "*.json"', 'package.json\nsource.ts\n'],
      ['rg --files -g "*.ts" -g "*.json" -g "!package.json"', 'source.ts\n'],
      ['rg --files -g "*.ts" | rg source | head -n 1', 'source.ts\n'],
      ["rg -n Entry source.ts | sed -n '1,1p'", '2:export type Entry = string;\n'],
      ['rg -n Entry source.ts || true', '2:export type Entry = string;\n'],
      [
        'rg -n export source.ts | head -n 1; cat source.ts',
        '1:export const value = 1;\nexport const value = 1;\nexport type Entry = string;\n',
      ],
      [
        'cat source.ts | head -n 1 && rg -n Entry source.ts | head -n 1',
        'export const value = 1;\n2:export type Entry = string;\n',
      ],
      ['rg --files -g "*.ts" | sort', 'source.ts\n'],
      ['cat source.ts | sort -u | head -n 1', 'export const value = 1;\n'],
      ['rg -n Entry source.ts 2>/dev/null || true', '2:export type Entry = string;\n'],
      ['rg -n "string;$" source.ts', '2:export type Entry = string;\n'],
      [String.raw`rg -n "\bEntry\b" source.ts`, '2:export type Entry = string;\n'],
      ['rg --files -g "*.ts" | rg "(^|/)source.ts$"', 'source.ts\n'],
      ['rg --files .agent', '.agent/coding-principles.md\n'],
      ['rg -n project .agent', '1:Use project rules.\n'],
      ['rg -n -A1 value source.ts', '1:export const value = 1;\n2-export type Entry = string;\n'],
      ['rg -nB1 Entry source.ts', '1-export const value = 1;\n2:export type Entry = string;\n'],
      [
        'rg -n --context=1 Entry source.ts',
        '1-export const value = 1;\n2:export type Entry = string;\n',
      ],
      ['rg -n -m1 export source.ts', '1:export const value = 1;\n'],
      ['rg -nS Entry source.ts', '2:export type Entry = string;\n'],
      [
        'cat source.ts && rg -n Entry source.ts | head -n 1',
        'export const value = 1;\nexport type Entry = string;\n2:export type Entry = string;\n',
      ],
    ]) {
      const plan = sourceReadPlan(cwd, { command });
      expect(plan).toBeDefined();
      expect(await executeSourceRead(cwd, plan!)).toBe(expected);
    }
    expect(
      sourceReadPlan(cwd, { command: 'rg --pre malicious "Entry" source.ts' }),
    ).toBeUndefined();
    expect(
      sourceReadPlan(cwd, { command: 'cat source.ts', shell: '/tmp/malicious-shell' }),
    ).toBeUndefined();
    expect(
      sourceReadPlan(cwd, { command: 'cat source.ts', env: { PATH: '/tmp' } }),
    ).toBeUndefined();
    expect(
      sourceReadPlan(cwd, { command: 'git -c alias.status=malicious status' }),
    ).toBeUndefined();
    expect(sourceReadPlan(cwd, { command: 'git diff --ext-diff' })).toBeUndefined();
    expect(
      sourceReadPlan(cwd, { command: 'cat source.ts | rg --pre malicious Entry' }),
    ).toBeUndefined();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
test('tracked symlinks, parent links, hardlinks, untracked and oversized sources are rejected', async () => {
  const root = await repository(),
    outside = await mkdtemp(join(tmpdir(), 'relory-outside-'));
  try {
    await writeFile(join(outside, 'outside.ts'), 'private data');
    await symlink(join(outside, 'outside.ts'), join(root, 'linked.ts'));
    await symlink(outside, join(root, 'nested'));
    await link(join(outside, 'outside.ts'), join(root, 'hard.ts'));
    await writeFile(join(root, 'untracked.ts'), 'unverified');
    await writeFile(join(root, 'large.ts'), 'x'.repeat(512 * 1024 + 1));
    await run('git', ['add', 'linked.ts', 'nested', 'hard.ts', 'large.ts'], { cwd: root });
    for (const name of ['linked.ts', 'nested/outside.ts', 'hard.ts', 'untracked.ts', 'large.ts']) {
      const plan = sourceReadPlan(root, { command: 'cat ' + name });
      expect(plan).toBeDefined();
      await expect(executeSourceRead(root, plan!)).rejects.toBeDefined();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
test('forged plans are rejected and successful local readers cannot clear an unrelated hold', async () => {
  const cwd = await repository(),
    host = { cwd, session: randomUUID(), harness: 'codex' as const };
  try {
    await initializeCaptureProvenance(host);
    const read = await prepareSourceRead(host, { command: 'cat source.ts' });
    expect(await captureProvenanceHeld(host)).toBe(false);
    await expect(
      completeSourceRead({ ...read!, plan: { ...read!.plan, directory: '/tmp' } }),
    ).rejects.toBeDefined();
    expect(await captureProvenanceHeld(host)).toBe(false);
    await expect(completeSourceRead(read!)).resolves.toContain('export const value');
    expect(await captureProvenanceHeld(host)).toBe(false);
    const second = await prepareSourceRead(host, { command: 'cat source.ts' });
    await initializeCaptureProvenance(host, true);
    await completeSourceRead(second!);
    await initializeCaptureProvenance(host, false);
    expect(await captureProvenanceHeld(host)).toBe(true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('the actual generated native hook rewrites only a verified read and its worker confirms it', async () => {
  const cwd = await repository(),
    host = { cwd, session: randomUUID(), harness: 'codex' as const };
  try {
    await initializeCaptureProvenance(host);
    const child = spawn(
      process.execPath,
      [resolve('examples/hooks/source-protection.mjs'), 'codex'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (b) => (out += b));
    child.stderr.resume();
    child.stdin.end(
      JSON.stringify({
        session_id: host.session,
        cwd,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: "sed -n '1,2p' source.ts" },
      }),
    );
    expect(await new Promise((done) => child.on('close', done))).toBe(0);
    const response = JSON.parse(out).hookSpecificOutput;
    expect(response.permissionDecision).toBe('allow');
    expect(await captureProvenanceHeld(host)).toBe(false);
    const result = await run('/bin/sh', ['-c', response.updatedInput.command]);
    expect(result.stdout).toBe('export const value = 1;\nexport type Entry = string;\n');
    expect(await captureProvenanceHeld(host)).toBe(false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('pre-existing untracked code needs the exact authenticated task baseline; new or changed bodies are rejected', async () => {
  const cwd = await repository(),
    host = { cwd, session: randomUUID(), harness: 'codex' as const };
  try {
    await writeFile(join(cwd, 'draft.test.ts'), 'export const example = true;');
    await initializeCaptureProvenance(host);
    const baseline = await workspaceBaseline(cwd);
    await rememberSourceBaseline(host, baseline);
    const approved = await prepareSourceRead(host, { command: 'cat draft.test.ts' });
    expect(await completeSourceRead(approved!)).toBe('export const example = true;');
    expect(await captureProvenanceHeld(host)).toBe(false);
    await writeFile(join(cwd, 'draft.test.ts'), 'export const example = false;');
    const changed = await prepareSourceRead(host, { command: 'cat draft.test.ts' });
    await expect(completeSourceRead(changed!)).rejects.toBeDefined();
    expect(await captureProvenanceHeld(host)).toBe(true);
    await writeFile(join(cwd, 'later.ts'), 'export const createdLater = true;');
    const later = await prepareSourceRead(host, { command: 'cat later.ts' });
    await expect(completeSourceRead(later!)).rejects.toBeDefined();
    await expect(
      executeSourceRead(cwd, sourceReadPlan(cwd, { command: 'cat later.ts' })!, baseline),
    ).rejects.toBeDefined();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== 'darwin')(
  'verified reads run inside the actual Codex read-only sandbox without cache writes',
  async () => {
    const cwd = await repository(),
      host = { cwd, session: randomUUID(), harness: 'codex' as const };
    try {
      await initializeCaptureProvenance(host);
      const command = await verifiedReadCommand(
        host,
        { command: 'cat source.ts' },
        resolve('examples/hooks/source-protection.mjs'),
      );
      const result = await run(
        'codex',
        ['sandbox', '-c', 'sandbox_mode="read-only"', '--', '/bin/sh', '-c', command!],
        { cwd, timeout: 15000 },
      );
      expect(result.stdout).toBe('export const value = 1;\nexport type Entry = string;\n');
      await expect(
        run(
          'codex',
          [
            'sandbox',
            '-c',
            'sandbox_mode="read-only"',
            '--',
            process.execPath,
            '-e',
            'require("fs").writeFileSync("forbidden-write", "x")',
          ],
          { cwd, timeout: 15000 },
        ),
      ).rejects.toBeDefined();
      expect(await captureProvenanceHeld(host)).toBe(false);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
  30000,
);

test('preflight verifies source boundaries without executing the query twice; query errors return no unverified source', async () => {
  const cwd = await repository(),
    host = { cwd, session: randomUUID(), harness: 'codex' as const };
  try {
    await initializeCaptureProvenance(host);
    const plan = sourceReadPlan(cwd, { command: "rg '(' source.ts" })!;
    await expect(executeSourceRead(cwd, plan, undefined, true)).resolves.toBe('');
    await expect(executeSourceRead(cwd, plan)).rejects.toBeDefined();
    const request = await prepareSourceRead(host, { command: "rg '(' source.ts" });
    expect(request).toBeDefined();
    await expect(completeSourceRead(request!)).rejects.toBeDefined();
    expect(await captureProvenanceHeld(host)).toBe(false);
    const safe = await prepareSourceRead(host, { command: 'cat source.ts' });
    await expect(completeSourceRead(safe!)).resolves.toContain('export const value');
    await expect(
      executeSourceRead(cwd, sourceReadPlan(cwd, { command: 'cat absent.ts' })!, undefined, true),
    ).rejects.toBeDefined();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('missing eligible paths cannot taint capture or launder files created after the permit', async () => {
  const cwd = await repository(),
    host = { cwd, session: randomUUID(), harness: 'codex' as const };
  try {
    await initializeCaptureProvenance(host);
    await rememberSourceBaseline(host, await workspaceBaseline(cwd));
    const missing = await prepareSourceRead(host, { command: 'cat absent.ts' });
    expect(missing).toBeDefined();
    await expect(completeSourceRead(missing!)).rejects.toBeDefined();
    await writeFile(join(cwd, 'absent.ts'), 'PRIVATE_UNATTESTED_SENTINEL');
    await expect(completeSourceRead(missing!)).rejects.toBeDefined();
    expect(await captureProvenanceHeld(host)).toBe(false);
    const safe = await prepareSourceRead(host, { command: 'cat source.ts' });
    await expect(completeSourceRead(safe!)).resolves.toContain('export const value');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
