import { spawnSync } from 'node:child_process';
import { readFile, writeFile, rename, rm, mkdir, lstat } from 'node:fs/promises';
import { realpath } from 'node:fs';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readPrivateFile } from '../packages/security/src/private-file.js';
import { claudePilotConfig } from './claude-pilot-config.js';
async function main() {
  const [workspaceArg, credentialArg, flag] = process.argv.slice(2);
  if (!workspaceArg || !credentialArg || (flag && flag !== '--dry-run')) throw new Error();
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error();
  const kit = dirname(fileURLToPath(import.meta.url));
  const workspace = await promisify(realpath.native)(resolve(workspaceArg));
  const credentialPath = resolve(credentialArg);
  const credential = JSON.parse((await readPrivateFile(credentialPath, 8192)).toString('utf8')) as {
    token: string;
    mcp_url: string;
    project_id: string;
    expires_at: string;
  };
  const helper = join(kit, 'claude-auth-headers.mjs');
  const guard = join(kit, 'context-guard.mjs');
  for (const file of [
    helper,
    guard,
    join(kit, 'native-memory.mjs'),
    join(kit, 'source-protection.mjs'),
  ]) {
    const info = await lstat(file);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o022
    )
      throw new Error();
  }
  const validation = spawnSync(process.execPath, [helper, credentialPath], {
    env: { ...process.env, CLAUDE_CODE_MCP_SERVER_URL: credential.mcp_url },
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 16384,
  });
  if (validation.status !== 0 || !validation.stdout.includes('Authorization')) throw new Error();
  const version = spawnSync('claude', ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 16384,
  });
  const parsed = /^(\d+)\.(\d+)\.(\d+)\b/.exec(version.stdout ?? '');
  if (
    version.status !== 0 ||
    !parsed ||
    Number(parsed[1]) < 2 ||
    (Number(parsed[1]) === 2 &&
      (Number(parsed[2]) < 1 || (Number(parsed[2]) === 1 && Number(parsed[3]) < 310)))
  )
    throw new Error();
  const directory = join(workspace, '.claude');
  let directoryExists = true;
  try {
    const info = await lstat(directory);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o022
    )
      throw new Error();
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      directoryExists = false;
    else throw error;
  }
  const settingsPath = join(directory, 'settings.local.json');
  let before: string | undefined;
  try {
    before = (await readPrivateFile(settingsPath, 128 * 1024)).toString('utf8');
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
  const desired = claudePilotConfig(
    before ? JSON.parse(before) : {},
    process.execPath,
    helper,
    guard,
    credentialPath,
    credential.mcp_url,
  );
  for (const server of ['relory', 'organization-context-pilot']) {
    const existing = spawnSync('claude', ['mcp', 'get', server], {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer: 128 * 1024,
    });
    if (existing.error || existing.signal || existing.status === 0) throw new Error();
  }
  if (flag === '--dry-run') {
    process.stdout.write('Pilot setup preflight passed. No configuration changed.\n');
    return;
  }
  if (!directoryExists) await mkdir(directory, { mode: 0o700 });
  const temporary = join(directory, `settings.relory-${randomUUID()}.tmp`);
  const next = JSON.stringify(desired.settings, null, 2) + '\n';
  let registered = false;
  try {
    await writeFile(temporary, next, { flag: 'wx', mode: 0o600 });
    const registration = spawnSync(
      'claude',
      ['mcp', 'add-json', '--scope', 'local', 'relory', JSON.stringify(desired.server)],
      { cwd: workspace, encoding: 'utf8', timeout: 10000, maxBuffer: 128 * 1024 },
    );
    registered = registration.status === 0;
    if (
      registration.status !== 0 ||
      (registration.stdout + registration.stderr).includes(credential.token)
    )
      throw new Error();
    const current = await readFile(settingsPath, 'utf8').catch((e: unknown) => {
      if (e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT') return undefined;
      throw e;
    });
    if (current !== before) throw new Error();
    await rename(temporary, settingsPath);
    process.stdout.write(
      'Relory configured for this workspace. Open a fresh Claude Code session and accept its normal workspace-trust prompt. No bearer stored in client configuration.\n',
    );
  } catch (error) {
    if (registered)
      spawnSync('claude', ['mcp', 'remove', '--scope', 'local', 'relory'], {
        cwd: workspace,
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 128 * 1024,
      });
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}
main().catch(() => {
  process.stderr.write(
    'Pilot setup failed. Check Node 22+, Claude Code 2.1.310+, private unexpired credentials, file permissions and existing Relory settings. Output withheld.\n',
  );
  process.exitCode = 1;
});
