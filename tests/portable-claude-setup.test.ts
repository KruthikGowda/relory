import { afterAll, beforeAll, expect, test } from 'vitest';
import { build } from 'esbuild';
import { mkdtemp, mkdir, writeFile, copyFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { newToken } from '../packages/security/src/index.js';
const run = promisify(execFile);
let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'relory-portable-test-'));
  await build({
    entryPoints: ['scripts/setup-claude-pilot.ts'],
    outfile: join(root, 'setup-claude.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import {createRequire as reloryCreateRequire} from 'node:module';const require=reloryCreateRequire(import.meta.url);",
    },
  });
  await copyFile('scripts/claude-auth-headers.mjs', join(root, 'claude-auth-headers.mjs'));
  await copyFile('examples/hooks/context-guard.mjs', join(root, 'context-guard.mjs'));
  await copyFile('examples/hooks/native-memory.mjs', join(root, 'native-memory.mjs'));
  await copyFile('examples/hooks/source-protection.mjs', join(root, 'source-protection.mjs'));
  await mkdir(join(root, 'bin'), { mode: 0o700 });
  await writeFile(
    join(root, 'bin', 'claude'),
    `#!${process.execPath}\nconst fs=require('node:fs');const path=require('node:path');const args=process.argv.slice(2);if(args[0]==='--version'){console.log('2.1.310 fixture');process.exit(0);}const state=process.env.RELORY_TEST_STATE;if(args[1]==='get')process.exit(fs.existsSync(state)||(process.env.RELORY_TEST_CONFLICT==='legacy'&&args[2]==='organization-context-pilot')?0:1);if(args[1]==='remove'){fs.rmSync(state,{force:true});process.exit(0);}if(args[1]==='add-json'){fs.writeFileSync(state,args.at(-1),{mode:0o600});if(process.env.RELORY_TEST_FAILURE==='output')console.log(process.env.RELORY_TEST_SYNTHETIC_TOKEN);else console.log('Registered');process.exit(0);}process.exit(1);\n`,
    { mode: 0o700 },
  );
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
async function sample() {
  const directory = await mkdtemp(join(root, 'case-'));
  const workspace = join(directory, 'workspace');
  await mkdir(workspace, { mode: 0o700 });
  await mkdir(join(workspace, '.claude'), { mode: 0o700 });
  const original = { theme: 'dark', permissions: { allow: ['Read'] } };
  await writeFile(join(workspace, '.claude/settings.local.json'), JSON.stringify(original), {
    mode: 0o600,
  });
  const token = newToken();
  const credential = join(directory, 'credential.json');
  await writeFile(
    credential,
    JSON.stringify({
      token,
      mcp_url: 'http://127.0.0.1:3000/mcp/projects/00000000-0000-4000-8000-000000000001',
      expires_at: new Date(Date.now() + 2592000_000).toISOString(),
    }),
    { mode: 0o600 },
  );
  return {
    directory,
    workspace,
    credential,
    token,
    original,
    state: join(directory, 'native-config.json'),
  };
}
test('portable setup configures native Claude without npm installs, bearer config or workspace trust bypass', async () => {
  const s = await sample();
  const env = {
    ...process.env,
    PATH: join(root, 'bin') + ':' + process.env.PATH,
    RELORY_TEST_STATE: s.state,
  };
  const output = await run(
    process.execPath,
    [join(root, 'setup-claude.mjs'), s.workspace, s.credential],
    { env },
  );
  expect((output.stdout + output.stderr).includes(s.token)).toBe(false);
  const config = JSON.parse(await readFile(s.state, 'utf8'));
  expect(config).not.toHaveProperty('headers');
  expect(config.headersHelper).toContain(s.credential);
  expect(JSON.stringify(config).includes(s.token)).toBe(false);
  const settingsPath = join(s.workspace, '.claude/settings.local.json');
  const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
  expect(settings.theme).toBe('dark');
  expect(settings.hooks.UserPromptSubmit[0].hooks[0].type).toBe('command');
  expect(settings.hooks.PreToolUse).toHaveLength(2);
  expect(settings.hasTrustDialogAccepted).toBeUndefined();
  expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
  let refused = false;
  try {
    await run(process.execPath, [join(root, 'setup-claude.mjs'), s.workspace, s.credential], {
      env,
    });
  } catch {
    refused = true;
  }
  expect(refused).toBe(true);
  expect(JSON.parse(await readFile(s.state, 'utf8'))).toEqual(config);
});
test('a registration output leak is withheld and rolled back without changing existing settings', async () => {
  const s = await sample();
  let failed = false;
  let echoed = false;
  try {
    await run(process.execPath, [join(root, 'setup-claude.mjs'), s.workspace, s.credential], {
      env: {
        ...process.env,
        PATH: join(root, 'bin') + ':' + process.env.PATH,
        RELORY_TEST_STATE: s.state,
        RELORY_TEST_FAILURE: 'output',
        RELORY_TEST_SYNTHETIC_TOKEN: s.token,
      },
    });
  } catch (error) {
    failed = true;
    const value = error as { stdout?: string; stderr?: string };
    echoed = ((value.stdout ?? '') + (value.stderr ?? '')).includes(s.token);
  }
  expect(failed).toBe(true);
  expect(echoed).toBe(false);
  expect(
    JSON.parse(await readFile(join(s.workspace, '.claude/settings.local.json'), 'utf8')),
  ).toEqual(s.original);
  await expect(stat(s.state)).rejects.toThrow();
});

test('a legacy Relory connection is refused to avoid attaching two project contexts', async () => {
  const s = await sample();
  let refused = false;
  try {
    await run(
      process.execPath,
      [join(root, 'setup-claude.mjs'), s.workspace, s.credential, '--dry-run'],
      {
        env: {
          ...process.env,
          PATH: join(root, 'bin') + ':' + process.env.PATH,
          RELORY_TEST_STATE: s.state,
          RELORY_TEST_CONFLICT: 'legacy',
        },
      },
    );
  } catch {
    refused = true;
  }
  expect(refused).toBe(true);
  expect(
    JSON.parse(await readFile(join(s.workspace, '.claude/settings.local.json'), 'utf8')),
  ).toEqual(s.original);
  await expect(stat(s.state)).rejects.toThrow();
});
