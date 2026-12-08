import { copyFile, chmod, mkdir, writeFile, stat, readFile, rename, lstat } from 'node:fs/promises';
import { realpath } from 'node:fs';
import { promisify } from 'node:util';
import { execFileSync, spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { readPrivateFile, assertPrivateDirectory } from '../packages/security/src/index.js';
import { runBetaSmoke } from './beta-smoke.js';
import { withTrustedProject } from './native-project-trust.js';
import { installClaudeContextGuard } from './claude-context-guard-settings.js';
import {
  installNativeLifecycle,
  nativeCapsuleBootstrap,
  nativePilotServerName,
  withCurrentLifecycleBootstrap,
} from './native-lifecycle-settings.js';
const [workspaceArg, claudeArg, codexArg, trustFlag] = process.argv.slice(2);
if (trustFlag && trustFlag !== '--trust-workspace') throw new Error('Unknown setup option');
if (!workspaceArg || !claudeArg || !codexArg)
  throw new Error('Expected workspace, Claude credential file, Codex credential file');
const workspace = await promisify(realpath.native)(resolve(workspaceArg));
if (!(await stat(workspace)).isDirectory()) throw new Error('Workspace missing');
const claudeVersion = execFileSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000 });
const version = /^(\d+)\.(\d+)\.(\d+)\b/.exec(claudeVersion)?.slice(1).map(Number);
if (
  !version ||
  version[0]! < 2 ||
  (version[0] === 2 && (version[1]! < 1 || (version[1] === 1 && version[2]! < 295)))
)
  throw new Error('Claude Code 2.1.295 or later is required for fail-closed command hooks');
const credential = async (path: string) => {
  try {
    return JSON.parse((await readPrivateFile(resolve(path), 8192)).toString('utf8'));
  } catch {
    throw new Error('Invalid private credential file; contents withheld');
  }
};
const claude = await credential(claudeArg);
const codex = await credential(codexArg);
if (
  claude.project_id !== codex.project_id ||
  claude.subject_id !== codex.subject_id ||
  claude.mcp_url !== codex.mcp_url
)
  throw new Error('Expected two sessions for the same user and project');
for (const c of [claude, codex]) await runBetaSmoke(c.mcp_url, c.token, c.project_id);
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const helper = resolve('scripts/claude-auth-headers.mjs');
const command = (path: string) => [process.execPath, helper, resolve(path)].map(quote).join(' ');
for (const path of [join(homedir(), '.claude.json'), join(homedir(), '.codex/config.toml')]) {
  if ((await lstat(path)).isSymbolicLink())
    throw new Error('Native config symlink requires manual setup');
}
const codexDirectory = join(workspace, '.codex');
const codexProjectPath = join(codexDirectory, 'config.toml');
const codexHelper = `env RELORY_NATIVE_CHECKPOINT=4 CLAUDE_CODE_MCP_SERVER_URL=${quote(codex.mcp_url)} ${command(codexArg)}`;
let existingCodex: string | undefined;
let codexConfigExists = true;
try {
  await lstat(codexProjectPath);
} catch (error) {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
    codexConfigExists = false;
  else throw new Error('Cannot inspect native project configuration', { cause: error });
}
if (codexConfigExists) {
  try {
    existingCodex = (await readPrivateFile(codexProjectPath, 8192)).toString('utf8');
  } catch {
    throw new Error('Existing native project configuration is not private or readable');
  }
}
const nativeClaude = JSON.parse(await readFile(join(homedir(), '.claude.json'), 'utf8'));
const serverName = nativePilotServerName(
  existingCodex,
  nativeClaude.projects?.[workspace]?.mcpServers,
);
const legacyCodex = `[mcp_servers.${serverName}]\nhttp_headers = { "X-Relory-Checkpoint" = "3" }\nurl = ${JSON.stringify(codex.mcp_url)}\nhttp_headers_helper = ${JSON.stringify(codexHelper)}\nstartup_timeout_sec = 20\ndefault_tools_approval_mode = "writes"\n`;
const expectedCodex =
  `developer_instructions = ${JSON.stringify(nativeCapsuleBootstrap)}\nmcp_optional_startup_grace_ms = 0\n${legacyCodex}` +
  ['context_action', 'complete_task', 'propose_context', 'pre_edit_check']
    .map((tool) => `\n[mcp_servers.${serverName}.tools.${tool}]\napproval_mode = "approve"\n`)
    .join('') +
  `\n[mcp_servers.${serverName}.tools.context_hook]\nenabled = false\n`;
if (
  existingCodex !== undefined &&
  withCurrentLifecycleBootstrap(existingCodex, serverName) !== expectedCodex &&
  existingCodex !== legacyCodex
)
  throw new Error('Existing native project configuration differs; review before replacing');
const globalCodexPath = join(homedir(), '.codex/config.toml');
const globalCodexBefore = await readFile(globalCodexPath, 'utf8');
const globalCodexAfter = trustFlag
  ? withTrustedProject(globalCodexBefore, workspace)
  : globalCodexBefore;
const privateBackup = resolve(`.local/pilot/claude-config-${Date.now()}.json`);
await copyFile(join(homedir(), '.claude.json'), privateBackup);
await chmod(privateBackup, 0o600);
const desiredClaude = {
  type: 'http',
  url: claude.mcp_url,
  headersHelper: 'env RELORY_NATIVE_CHECKPOINT=4 ' + command(claudeArg),
};
const existingClaude = nativeClaude.projects?.[workspace]?.mcpServers?.[serverName];
if (
  existingClaude &&
  (Object.keys(existingClaude).length !== 3 ||
    Object.entries(desiredClaude).some(([key, value]) => existingClaude[key] !== value))
)
  throw new Error('Existing Claude project connection differs; review before replacing');
const server = JSON.stringify(desiredClaude);
// Reject conflicting guard settings before installing a new project connection.
await installClaudeContextGuard(workspace);
const env = { ...process.env };
delete env.CONTEXT_SESSION_TOKEN;
if (!existingClaude) {
  const child = spawn('claude', ['mcp', 'add-json', '--scope', 'local', serverName, server], {
    cwd: workspace,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (b) => (output += b));
  child.stderr.on('data', (b) => (output += b));
  const code = await new Promise<number | null>((done, reject) => {
    child.once('error', reject);
    child.once('close', done);
  });
  if (code !== 0 || output.includes(claude.token))
    throw new Error('Claude registration failed; output withheld');
}
if (existingCodex === undefined) {
  await mkdir(codexDirectory, { mode: 0o700, recursive: true });
  await assertPrivateDirectory(codexDirectory);
  await writeFile(codexProjectPath, expectedCodex, { flag: 'wx', mode: 0o600 });
}
if (
  existingCodex === legacyCodex ||
  (existingCodex !== undefined &&
    existingCodex !== expectedCodex &&
    withCurrentLifecycleBootstrap(existingCodex, serverName) === expectedCodex)
) {
  const backup = resolve(`.local/pilot/project-config-${Date.now()}.toml`);
  await writeFile(backup, existingCodex, { flag: 'wx', mode: 0o600 });
  const temporary = `${codexProjectPath}.pilot-${process.pid}`;
  await writeFile(temporary, expectedCodex, { flag: 'wx', mode: 0o600 });
  if ((await readPrivateFile(codexProjectPath, 8192)).toString('utf8') !== existingCodex)
    throw Error('Project config changed concurrently; retry');
  await rename(temporary, codexProjectPath);
}
const checkpointScript = resolve('examples/hooks/native-memory.mjs');
await installNativeLifecycle(workspace, 'claude', serverName, {
  nodePath: process.execPath,
  scriptPath: checkpointScript,
  credentialPath: resolve(claudeArg),
});
await installNativeLifecycle(workspace, 'codex', serverName, {
  nodePath: process.execPath,
  scriptPath: checkpointScript,
  credentialPath: resolve(codexArg),
});
if (trustFlag === '--trust-workspace') {
  const configPath = join(homedir(), '.claude.json');
  const raw = await readFile(configPath, 'utf8');
  const config = JSON.parse(raw);
  if (!config.projects?.[workspace]?.mcpServers?.[serverName])
    throw new Error('Native project entry missing');
  config.projects[workspace].hasTrustDialogAccepted = true;
  const temporary = `${configPath}.pilot-${process.pid}`;
  await writeFile(temporary, JSON.stringify(config, null, 2), { flag: 'wx', mode: 0o600 });
  if ((await readFile(configPath, 'utf8')) !== raw)
    throw new Error('Claude config changed concurrently; retry trust setup');
  await rename(temporary, configPath);
  if (globalCodexAfter !== globalCodexBefore) {
    const codexBackup = resolve(`.local/pilot/codex-config-${Date.now()}.toml`);
    await writeFile(codexBackup, globalCodexBefore, { flag: 'wx', mode: 0o600 });
    const codexTemporary = `${globalCodexPath}.pilot-${process.pid}`;
    await writeFile(codexTemporary, globalCodexAfter, { flag: 'wx', mode: 0o600 });
    if ((await readFile(globalCodexPath, 'utf8')) !== globalCodexBefore)
      throw new Error('Codex config changed concurrently; retry trust setup');
    await rename(codexTemporary, globalCodexPath);
  }
}
process.stdout.write(
  `Relory MCP lifecycle and Claude guard configured. Restart both clients and review the three project context hooks in Codex /hooks once. Workspace trust ${trustFlag ? 'explicitly granted' : 'must already exist or be granted in the client'}. No bearer stored in client config. Direct hooks use server screening; Codex pre-send enforcement is not guaranteed.\n`,
);
