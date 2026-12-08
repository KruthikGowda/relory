import { spawnSync } from 'node:child_process';
import { readFile, writeFile, rename, rm, mkdir, lstat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readPrivateFile, assertPrivateDirectory } from '../packages/security/src/private-file.js';
import { withNativeLifecycle } from './native-lifecycle-settings.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
async function main() {
  const [file, flag] = process.argv.slice(2);
  if (!file || (flag && flag !== '--dry-run') || Number(process.versions.node.split('.')[0]) < 22)
    throw Error();
  const credentialPath = resolve(file),
    kit = dirname(fileURLToPath(import.meta.url));
  const c = JSON.parse((await readPrivateFile(credentialPath, 8192)).toString('utf8'));
  const url = new URL(c.mcp_url);
  if (
    c.credential_type !== 'organization' ||
    !/^ctx_[A-Za-z0-9_-]{43}$/.test(c.token) ||
    Date.parse(c.expires_at) <= Date.now() ||
    !Number.isFinite(Date.parse(c.expires_at)) ||
    url.pathname !== '/mcp' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))
    )
  )
    throw Error();
  const version = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000 });
  const parsed = /^(\d+)\.(\d+)\.(\d+)\b/.exec(version.stdout ?? '');
  if (
    version.status !== 0 ||
    !parsed ||
    Number(parsed[1]) < 2 ||
    (Number(parsed[1]) === 2 &&
      (Number(parsed[2]) < 1 || (Number(parsed[2]) === 1 && Number(parsed[3]) < 310)))
  )
    throw Error();
  const helper = join(kit, 'claude-auth-headers.mjs'),
    guard = join(kit, 'context-guard.mjs'),
    stop = join(kit, 'native-memory.mjs');
  for (const p of [helper, guard, stop, join(kit, 'source-protection.mjs')]) {
    const s = await lstat(p);
    if (!s.isFile() || s.isSymbolicLink() || s.uid !== process.getuid?.() || s.mode & 0o022)
      throw Error();
  }
  const configDir = join(homedir(), '.claude');
  // Read-only validation runs for dry-run too; no directory/config mutation yet.
  try {
    await assertPrivateDirectory(configDir);
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') throw e;
  }
  const settings = join(configDir, 'settings.json');
  let before: string | undefined;
  try {
    before = (await readPrivateFile(settings, 128 * 1024)).toString('utf8');
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') throw e;
  }
  for (const alias of ['relory', 'organization-context-pilot']) {
    const connection = spawnSync('claude', ['mcp', 'get', alias], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 128 * 1024,
    });
    if (connection.status === 0) throw Error('Conflicting existing connection');
  }
  const next = withNativeLifecycle(
    before ? JSON.parse(before) : {},
    'claude',
    'relory',
    { nodePath: process.execPath, scriptPath: stop, credentialPath },
    true,
  );
  // Real HTTPS/auth/tool-discovery preflight before modifying any client config.
  const client = new Client({ name: 'relory-organization-onboarding', version: '1' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(10000) }),
        requestInit: {
          headers: { Authorization: `Bearer ${c.token}`, 'X-Relory-Harness': 'claude' },
          redirect: 'error',
        },
        redirectPolicy: 'same-origin',
      }),
    );
    const tools = await client.listTools();
    if (
      !tools.tools.some((t) => t.name === 'list_projects') ||
      !tools.tools.some((t) => t.name === 'context_hook')
    )
      throw Error();
    const projects = await client.callTool({ name: 'list_projects', arguments: {} });
    if (projects.isError) throw Error();
  } finally {
    await client.close();
  }
  if (flag === '--dry-run') {
    console.log(
      'Public MCP authentication and project discovery passed. No client configuration changed.',
    );
    return;
  }
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(configDir);
  const command = [process.execPath, helper, credentialPath, 'claude'].map(quote).join(' ');
  const server = { type: 'http', url: url.href, headersHelper: command };
  const tmp = `${settings}.${randomUUID()}.tmp`;
  let registered = false;
  try {
    await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    const add = spawnSync(
      'claude',
      ['mcp', 'add-json', '--scope', 'user', 'relory', JSON.stringify(server)],
      { encoding: 'utf8', timeout: 10000, maxBuffer: 128 * 1024 },
    );
    registered = add.status === 0;
    if (!registered || (add.stdout + add.stderr).includes(c.token)) throw Error();
    const current = await readFile(settings, 'utf8').catch((e) => {
      if ((e as { code?: string }).code === 'ENOENT') return undefined;
      throw e;
    });
    if (current !== before) throw Error();
    if (before)
      await writeFile(`${settings}.relory-${Date.now()}.backup`, before, {
        flag: 'wx',
        mode: 0o600,
      });
    await rename(tmp, settings);
    console.log(
      'Relory connected once for this user. Start fresh Claude Code/Desktop Code sessions; native workspace hints select authorized projects. No bearer stored in client settings.',
    );
  } catch (e) {
    if (registered)
      spawnSync('claude', ['mcp', 'remove', '--scope', 'user', 'relory'], {
        encoding: 'utf8',
        timeout: 5000,
      });
    throw e;
  } finally {
    await rm(tmp, { force: true });
  }
}
main().catch(() => {
  console.error(
    'Organization setup failed. Check the public connection, private unexpired credential, Node/Claude versions and conflicting Relory configuration. Secret and client output withheld.',
  );
  process.exitCode = 1;
});
