import { test, expect } from 'vitest';
import { mkdtemp, readFile, rm, mkdir, copyFile, symlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { buildClaudePluginRelease, pluginReleaseFiles } from '../scripts/claude-plugin-release.js';
const exec = promisify(execFile);
test('code-only native release has an exact archive allowlist, approved endpoint and matching pinned digest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-release-test-'));
  try {
    const result = await buildClaudePluginRelease(
      'integrations/claude/relory',
      root,
      'https://pilot.example.test/mcp',
    );
    const catalog = JSON.parse(await readFile(result.catalog, 'utf8'));
    expect(catalog.plugins[0].source.source).toBe('archive');
    expect(catalog.plugins[0].source.url).toBe(
      'https://pilot.example.test/plugins/relory-' + result.version + '.zip',
    );
    expect(catalog.plugins[0].source.sha256).toBe(
      createHash('sha256')
        .update(await readFile(result.archive))
        .digest('hex'),
    );
    const inspection = await exec('python3', [
      '-c',
      "import zipfile,json,sys\nwith zipfile.ZipFile(sys.argv[1]) as z: print(json.dumps({'files':sorted(z.namelist()),'manifest':json.loads(z.read('.claude-plugin/plugin.json')),'approved':json.loads(z.read('scripts/approved-endpoints.json'))}))",
      result.archive,
    ]);
    const content = JSON.parse(inspection.stdout);
    expect(content.files).toEqual([...pluginReleaseFiles].sort());
    expect(content.manifest.version).toBe(catalog.plugins[0].version);
    expect(content.approved).toEqual(['https://pilot.example.test/mcp']);
    expect(content.manifest.userConfig.api_token.sensitive).toBe(true);
    expect(content.manifest.userConfig.api_token).not.toHaveProperty('default');
    const extracted = join(root, 'outside-checkout');
    await exec('unzip', ['-q', result.archive, '-d', extracted]);
    const guard = await exec(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import {runPluginHook} from './scripts/runtime.mjs';
      const event = (tool_input) => JSON.stringify({
        hook_event_name: 'PreToolUse', tool_name: 'mcp__plugin_relory_relory__handoff_inbox',
        cwd: process.cwd(), tool_input,
      });
      const approved = ['https://pilot.example.test/mcp'];
      const outputs = await Promise.all([
        runPluginHook('guard', event({}), {}, approved),
        runPluginHook('guard', event({authorization: 'ctx_' + 'a'.repeat(43)}), {}, approved),
      ]);
      process.stdout.write(JSON.stringify(outputs.map((item) => JSON.parse(item))));
    `,
      ],
      { cwd: extracted },
    );
    expect(JSON.parse(guard.stdout)).toEqual([
      {},
      expect.objectContaining({
        hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }),
      }),
    ]);
    const again = await buildClaudePluginRelease(
      'integrations/claude/relory',
      root,
      'https://pilot.example.test/mcp',
    );
    expect(again.sha256).toBe(result.sha256);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('release refuses insecure endpoints and symlinked artifact inputs instead of packaging arbitrary local files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-release-boundary-'));
  try {
    await expect(
      buildClaudePluginRelease(
        'integrations/claude/relory',
        join(root, 'output'),
        'http://public.example/mcp',
      ),
    ).rejects.toThrow();
    const source = join(root, 'source');
    for (const file of pluginReleaseFiles) {
      await mkdir(dirname(join(source, file)), { recursive: true });
      if (file === 'scripts/runtime.mjs')
        await symlink(join(root, 'private-canary'), join(source, file));
      else await copyFile(join('integrations/claude/relory', file), join(source, file));
    }
    await expect(
      buildClaudePluginRelease(source, join(root, 'output'), 'https://pilot.example.test/mcp'),
    ).rejects.toThrow();
    await rm(join(source, 'scripts'), { recursive: true });
    const external = join(root, 'external');
    await mkdir(external);
    for (const file of ['runtime.mjs', 'approved-endpoints.json'])
      await copyFile(join('integrations/claude/relory/scripts', file), join(external, file));
    await symlink(external, join(source, 'scripts'));
    await expect(
      buildClaudePluginRelease(source, join(root, 'output'), 'https://pilot.example.test/mcp'),
    ).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
