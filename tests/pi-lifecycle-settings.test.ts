import { expect, test } from 'vitest';
import { withPiLifecycleSettings } from '../scripts/setup-pi-lifecycle.js';

test('native Pi setup explicitly loads the bundle and excludes the legacy adapter without reinstalling it', () => {
  const original = { extensions: ['other.ts'], packages: ['npm:unrelated'], theme: 'dark' };
  const result = withPiLifecycleSettings(original);
  expect(result.extensions).toEqual(['other.ts', '+builtin:mcp', './extensions/relory.mjs']);
  expect(result.packages).toEqual([
    'npm:unrelated',
    {
      source: 'npm:pi-mcp-adapter',
      autoload: false,
      extensions: ['!**/*'],
      skills: [],
      prompts: [],
      themes: [],
    },
  ]);
  expect(original).toEqual({
    extensions: ['other.ts'],
    packages: ['npm:unrelated'],
    theme: 'dark',
  });
  expect(withPiLifecycleSettings(result)).toEqual(result);
});
test('native setup rejects an intentional project-level MCP disable instead of silently overriding it', () => {
  expect(() => withPiLifecycleSettings({ extensions: ['-builtin:mcp'] })).toThrow();
  expect(() => withPiLifecycleSettings({ packages: {} })).toThrow();
});

test('a cached native entrypoint loads a changed trusted helper without restarting the host', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises'),
    { tmpdir } = await import('node:os'),
    { join } = await import('node:path'),
    { execFile } = await import('node:child_process'),
    { promisify } = await import('node:util'),
    { piLifecycleExtensionSource } = await import('../scripts/setup-pi-lifecycle.js');
  const dir = await mkdtemp(join(tmpdir(), 'relory-pi-refresh-'));
  try {
    const helper = join(dir, 'helper.mjs'),
      wrapper = join(dir, 'relory.mjs');
    await writeFile(helper, 'export function installPiLifecycle(pi) { pi.version = 1; }', {
      mode: 0o600,
    });
    await writeFile(wrapper, piLifecycleExtensionSource(helper, join(dir, 'private.json'), dir), {
      mode: 0o600,
    });
    const runner = `import {writeFile} from 'node:fs/promises'; import extension from './relory.mjs'; const a={}; await extension(a); await writeFile('./helper.mjs','export function installPiLifecycle(pi) { pi.version = 2; }'); const b={}; await extension(b); if(a.version!==1||b.version!==2)throw Error('Stale helper'); console.log('updated');`;
    await writeFile(join(dir, 'probe.mjs'), runner, { mode: 0o600 });
    const result = await promisify(execFile)(process.execPath, ['probe.mjs'], { cwd: dir });
    expect(result.stdout.trim()).toBe('updated');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
