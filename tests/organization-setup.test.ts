import { beforeAll, afterAll, expect, test } from 'vitest';
import { build } from 'esbuild';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
const run = promisify(execFile);
let directory: string,
  f: Awaited<ReturnType<typeof fixture>>,
  app: Awaited<ReturnType<typeof buildApp>>,
  credential: string,
  token: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'relory-org-setup-'));
  f = await fixture();
  token = newToken();
  await f.owner.query(
    "INSERT INTO app.organization_memberships VALUES($1,$2,'maintainer',true,false)",
    [f.org, f.subject],
  );
  await f.owner.query(
    "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at)VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour')",
    [
      randomUUID(),
      f.org,
      f.subject,
      tokenDigest(token),
      ['context:read', 'context:publish', 'context:explore', 'work:write'],
    ],
  );
  app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3189', rateLimit: 10000 });
  await app.listen({ host: '127.0.0.1', port: 3189 });
  credential = join(directory, 'credential.json');
  await writeFile(
    credential,
    JSON.stringify({
      credential_type: 'organization',
      token,
      mcp_url: 'http://127.0.0.1:3189/mcp',
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    }),
    { mode: 0o600 },
  );
  await build({
    entryPoints: ['scripts/setup-organization-pilot.ts'],
    outfile: join(directory, 'setup.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import {createRequire as reloryCreateRequire} from 'node:module';const require=reloryCreateRequire(import.meta.url);",
    },
  });
  for (const [source, name] of [
    ['scripts/claude-auth-headers.mjs', 'claude-auth-headers.mjs'],
    ['examples/hooks/context-guard.mjs', 'context-guard.mjs'],
    ['examples/hooks/native-memory.mjs', 'native-memory.mjs'],
    ['examples/hooks/source-protection.mjs', 'source-protection.mjs'],
  ])
    await copyFile(source!, join(directory, name!));
  await mkdir(join(directory, 'bin'), { mode: 0o700 });
  await writeFile(
    join(directory, 'bin/claude'),
    `#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv.slice(2);const p=process.env.RELORY_TEST_STATE;if(a[0]==='--version'){console.log('2.1.321');process.exit(0)}if(a[1]==='get')process.exit(fs.existsSync(p)?0:1);if(a[1]==='add-json'){fs.writeFileSync(p,a.at(-1),{mode:0o600});process.exit(0)}if(a[1]==='remove'){fs.rmSync(p,{force:true});process.exit(0)}process.exit(1);\n`,
    { mode: 0o700 },
  );
});
afterAll(async () => {
  await app?.close();
  await f?.db.close();
  await rm(directory, { recursive: true, force: true });
});
test('portable organization installer preflights real MCP, preserves global settings and installs one root connection', async () => {
  const home = join(directory, 'relory-vitest-installer-home');
  await mkdir(home, { mode: 0o700 });
  await mkdir(join(home, '.claude'), { mode: 0o700 });
  const settings = join(home, '.claude/settings.json');
  await writeFile(settings, JSON.stringify({ theme: 'dark' }), { mode: 0o600 });
  const state = join(directory, 'client.json');
  const env = {
    ...process.env,
    RELORY_TEST_PRIVATE_HOME: home,
    PATH: join(directory, 'bin') + ':' + process.env.PATH,
    RELORY_TEST_STATE: state,
  };
  const setupArgs = [
    '--import',
    new URL('./isolated-home.mjs', import.meta.url).href,
    join(directory, 'setup.mjs'),
    credential,
  ];
  const dry = await run(process.execPath, [...setupArgs, '--dry-run'], { env });
  expect(dry.stdout).toContain('passed');
  expect(dry.stdout + dry.stderr).not.toContain(token);
  expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({ theme: 'dark' });
  await expect(stat(state)).rejects.toThrow();
  await run(process.execPath, setupArgs, { env });
  const config = JSON.parse(await readFile(state, 'utf8'));
  expect(config.url).toBe('http://127.0.0.1:3189/mcp');
  expect(config.headers).toBeUndefined();
  expect(JSON.stringify(config)).not.toContain(token);
  const installed = JSON.parse(await readFile(settings, 'utf8'));
  expect(installed.theme).toBe('dark');
  expect(installed.hooks.UserPromptSubmit[0].hooks[0].type).toBe('command');
  expect(installed.hooks.Stop[0].hooks[0].type).toBe('command');
  const before = await readFile(settings, 'utf8');
  await expect(run(process.execPath, [...setupArgs, '--dry-run'], { env })).rejects.toThrow();
  expect(await readFile(settings, 'utf8')).toBe(before);
});
