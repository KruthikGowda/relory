import { renewManagedConnection } from './renew-managed-connection.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  validateNativeConnection,
  storeNativeConnection,
  loadNativeConnection,
  keychainCommand,
} from './native-connection.js';
import { assertPrivateDirectory } from '../packages/security/src/private-file.js';

const providers = ['claude', 'codex', 'gemini', 'pi', 'opencode'] as const;
type Provider = (typeof providers)[number];
const channel = 'relory-managed';
const launchLabel = 'com.relory.managed-update';
const execute = promisify(execFile);
function publicOrigin(input: string) {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.origin !== input) throw Error('Invalid Relory URL.');
  return url.origin;
}
function hash(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}
async function download(origin: string, path: string, limit: number) {
  const response = await fetch(origin + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.body) throw Error('Relory is unavailable.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw Error('Unexpected Relory download.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function replace(
  target: string,
  content: string | Buffer,
  beforeRename?: () => Promise<void>,
) {
  const temporary = target + '.' + randomBytes(8).toString('hex');
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
    await beforeRename?.();
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}
export async function refreshRuntime(root: string, origin: string, fetchFile = download) {
  const manifest = JSON.parse((await fetchFile(origin, '/relory-runtime.json', 2048)).toString());
  if (!/^[a-f0-9]{64}$/.test(manifest.sha256)) throw Error('Invalid Relory update.');
  const runtime = join(root, 'runtime.mjs');
  const current = await readFile(runtime).catch(() => undefined);
  if (current && hash(current) === manifest.sha256) return;
  const incoming = await fetchFile(origin, '/relory-runtime.mjs', 8 * 1024 * 1024);
  if (hash(incoming) !== manifest.sha256) throw Error('Relory update did not match its digest.');
  await replace(runtime, incoming);
}
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
async function writeJson(root: string, path: string, value: unknown) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await replace(target, JSON.stringify(value, null, 2) + '\n');
}

export async function preparePackages(root: string, origin: string, node: string) {
  const runtime = join(root, 'runtime.mjs');
  const args = (mode: string, provider: Provider) => [runtime, mode, origin, provider];
  const command = (mode: string, provider: Provider) =>
    [node, ...args(mode, provider)].map(shellQuote).join(' ');
  const mcp = (provider: Provider) => ({ command: node, args: args('mcp', provider) });
  const hook = (mode: string, provider: Provider) => [
    { hooks: [{ type: 'command', command: command(mode, provider), timeout: 8 }] },
  ];
  const name = 'relory-inbox';
  const description = 'Relory teammate inbox and project context';
  for (const provider of ['claude', 'codex'] as const) {
    const base = join(root, provider);
    const dir = 'plugins/relory-inbox';
    if (provider === 'claude') {
      await writeJson(base, '.claude-plugin/marketplace.json', {
        name: channel,
        description: 'Managed Relory integrations for invited teammates.',
        owner: { name: 'Relory' },
        plugins: [{ name, source: './' + dir, description }],
      });
      await writeJson(base, dir + '/.claude-plugin/plugin.json', {
        name,
        version: '1.0.0',
        description,
        author: { name: 'Relory' },
        network: { hosts: [new URL(origin).hostname] },
      });
      await writeJson(base, dir + '/.mcp.json', { relory: mcp(provider) });
    } else {
      await writeJson(base, '.agents/plugins/marketplace.json', {
        name: channel,
        interface: { displayName: 'Relory' },
        plugins: [
          {
            name,
            source: { source: 'local', path: './' + dir },
            policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
            category: 'Productivity',
          },
        ],
      });
      await writeJson(base, dir + '/.codex-plugin/plugin.json', {
        name,
        version: '1.0.0',
        description,
        mcpServers: './.mcp.json',
        hooks: './hooks/hooks.json',
      });
      await writeJson(base, dir + '/.mcp.json', { mcpServers: { relory: mcp(provider) } });
    }
    await writeJson(base, dir + '/hooks/hooks.json', {
      hooks: { UserPromptSubmit: hook('prompt', provider), Stop: hook('stop', provider) },
    });
  }
  await writeJson(root, 'gemini/gemini-extension.json', {
    name,
    version: '1.0.0',
    description,
    mcpServers: { relory: mcp('gemini') },
  });
  const geminiHook = (mode: string) => [
    { hooks: [{ type: 'command', name, command: command(mode, 'gemini'), timeout: 8000 }] },
  ];
  await writeJson(root, 'gemini/hooks/hooks.json', {
    hooks: { BeforeAgent: geminiHook('prompt'), AfterAgent: geminiHook('stop') },
  });

  await writeJson(root, 'pi/package.json', {
    name: 'relory-inbox',
    version: '1.0.0',
    type: 'module',
    private: true,
    pi: { extensions: ['./extension.mjs'] },
  });
  await replace(
    join(root, 'pi', 'extension.mjs'),
    `import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export default function (pi) {
  pi.registerMcpServer('relory', ${JSON.stringify({ type: 'stdio', ...mcp('pi') })});
  async function hook(mode, ctx) {
    const probe = execute(${JSON.stringify(node)}, [...${JSON.stringify(args('prompt', 'pi'))}.slice(0, 1), mode, ${JSON.stringify(origin)}, 'pi'], { timeout: 8000 });
    probe.child.stdin.end(JSON.stringify({ cwd: ctx.cwd, session_id: ctx.sessionManager.getSessionId() }));
    return JSON.parse((await probe).stdout);
  }
  pi.on('before_agent_start', async (_event, ctx) => {
    try {
      const notice = (await hook('prompt', ctx)).systemMessage;
      ctx.ui?.setStatus('relory', notice ?? '');
    } catch {
      ctx.ui?.setStatus('relory', '');
    }
  });
  pi.on('agent_before_settle', async (_event, ctx) => {
    try { await hook('stop', ctx); } catch { /* advisory */ }
  });
}
`,
  );
  return { node, opencodeCommand: [node, ...args('mcp', 'opencode')] };
}
async function configureOpenCode(command: string[]) {
  const directory = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Preserve hand-edited JSONC and custom config paths. An additional config
  // risks overriding the existing configuration, so surface the exact failure.
  const files = ['opencode.json', 'opencode.jsonc'];
  if (process.env.OPENCODE_CONFIG || process.env.OPENCODE_CONFIG_CONTENT)
    throw Error('OpenCode uses a custom configuration.');
  const contents = await Promise.all(
    files.map((name) =>
      readFile(join(directory, name), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      }),
    ),
  );
  if (contents[1] !== undefined) throw Error('OpenCode has a hand-edited JSONC configuration.');
  const existing = contents[0] === undefined ? {} : JSON.parse(contents[0]);
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) throw Error();
  if (
    existing.mcp?.relory &&
    JSON.stringify(existing.mcp.relory.command) !== JSON.stringify(command)
  )
    throw Error('OpenCode already has a separate Relory connection.');
  await writeJson(directory, files[0]!, {
    ...existing,
    mcp: { ...existing.mcp, relory: { type: 'local', command, timeout: 8000, enabled: true } },
  });
}

const claudeMarketplace = 'relory-team';
const fullClaudePlugin = 'relory@' + claudeMarketplace;

function jsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('Invalid Claude Code settings.');
  return value as Record<string, unknown>;
}

async function assertClaudeDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0)
    throw Error('Unsafe Claude Code configuration path.');
}

async function readClaudeSettings(path: string) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0)
      throw Error('Unsafe Claude Code configuration file.');
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

export async function enableClaudeMarketplaceUpdates(directory: string, origin: string) {
  const url = publicOrigin(origin) + '/plugins/marketplace.json';
  const exactMarketplace = (entry: unknown) => {
    const marketplace = jsonObject(entry);
    const source = jsonObject(marketplace.source);
    if (source.source !== 'url' || source.url !== url)
      throw Error('Claude Code tracks a different Relory marketplace.');
    return marketplace;
  };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await assertClaudeDirectory(directory);
  const plugins = join(directory, 'plugins');
  const hasPluginDirectory = await assertClaudeDirectory(plugins).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    },
  );
  if (hasPluginDirectory) {
    const cached = await readClaudeSettings(join(plugins, 'known_marketplaces.json'));
    const marketplace =
      cached === undefined ? undefined : jsonObject(JSON.parse(cached))[claudeMarketplace];
    if (marketplace !== undefined) exactMarketplace(marketplace);
  }
  const target = join(directory, 'settings.json');
  const original = await readClaudeSettings(target);
  const settings = original === undefined ? {} : jsonObject(JSON.parse(original));
  // Claude gives the canonical key precedence when both aliases exist.
  const key =
    settings.extraKnownMarketplaces === undefined && settings.additionalMarketplaces !== undefined
      ? 'additionalMarketplaces'
      : 'extraKnownMarketplaces';
  for (const field of ['extraKnownMarketplaces', 'additionalMarketplaces']) {
    if (settings[field] === undefined) continue;
    const marketplace = jsonObject(settings[field])[claudeMarketplace];
    if (marketplace !== undefined) exactMarketplace(marketplace);
  }
  const marketplaces = settings[key] === undefined ? {} : jsonObject(settings[key]);
  const current =
    marketplaces[claudeMarketplace] === undefined
      ? { source: { source: 'url', url } }
      : exactMarketplace(marketplaces[claudeMarketplace]);
  if (current.autoUpdate === true) return;
  marketplaces[claudeMarketplace] = { ...current, autoUpdate: true };
  settings[key] = marketplaces;
  await replace(target, JSON.stringify(settings, null, 2) + '\n', async () => {
    if ((await readClaudeSettings(target)) !== original)
      throw Error('Claude Code settings changed during setup. Run setup again.');
  });
}

async function hasFullClaudePlugin() {
  const { stdout } = await execute('claude', ['plugin', 'list', '--json'], { timeout: 8000 });
  const installed: unknown = JSON.parse(stdout);
  if (!Array.isArray(installed)) throw Error('Claude Code plugin inventory is unavailable.');
  return installed.some((plugin: unknown) => jsonObject(plugin).id === fullClaudePlugin);
}

async function consent(providers: Provider[], origin: string): Promise<Provider[]> {
  const capability = randomBytes(32).toString('base64url');
  return new Promise((done, reject) => {
    const confirm = createServer(
      { requestTimeout: 5000, headersTimeout: 3000 },
      async (req, res) => {
        const address = confirm.address();
        if (!address || typeof address === 'string') return res.end();
        const host = `127.0.0.1:${address.port}`;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const nonce = randomBytes(18).toString('base64url');
        res.setHeader(
          'Content-Security-Policy',
          `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
        );
        if (req.headers.host !== host || req.url !== '/') {
          res.writeHead(403).end();
          return;
        }
        if (req.method === 'GET') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Relory setup</title>
<h1>Connect your agents to Relory</h1><p>Relory server: <strong>${xml(origin)}</strong></p>
<p>Choose the clients to connect. Relory stores your credential in macOS Keychain and checks for hook updates daily.</p>
${providers.includes('claude') ? '<p>Selecting Claude Code also enables automatic plugin updates from the Relory marketplace.</p>' : ''}
<form>${providers.map((provider) => `<p><label><input type="checkbox" name="provider" value="${provider}" checked> ${provider}</label></p>`).join('')}<button>Install Relory</button></form>
<p role="status"></p><script nonce="${nonce}">const key=location.hash.slice(1);history.replaceState(null,'','/');
document.querySelector('form').onsubmit=async (e)=>{e.preventDefault();const p=[...new FormData(e.target).values()];if(!p.length)return;
const response=await fetch('/',{method:'POST',headers:{'x-relory-setup':key,'content-type':'application/json'},body:JSON.stringify(p)});
document.querySelector('[role=status]').textContent=response.ok?'Continue in Terminal to see each client’s result.':'Examplep expired. Rerun your command.';if(response.ok)e.target.remove();};</script></html>`);
          return;
        }
        const proof = req.headers['x-relory-setup'];
        if (
          req.method !== 'POST' ||
          req.headers.origin !== 'http://' + host ||
          typeof proof !== 'string' ||
          !/^[A-Za-z0-9_-]{43}$/.test(proof) ||
          !timingSafeEqual(Buffer.from(proof), Buffer.from(capability))
        ) {
          res.writeHead(403).end();
          return;
        }
        try {
          let bytes = 0;
          const chunks = [];
          for await (const chunk of req) {
            bytes += chunk.length;
            if (bytes > 512) throw Error();
            chunks.push(chunk);
          }
          const requested: unknown = JSON.parse(Buffer.concat(chunks).toString());
          if (
            !Array.isArray(requested) ||
            !requested.length ||
            requested.some((p) => !providers.includes(p))
          )
            throw Error();
          res.writeHead(200).end();
          confirm.close();
          done([...new Set(requested)]);
        } catch {
          res.writeHead(400).end();
        }
      },
    );
    const timer = setTimeout(() => {
      confirm.closeAllConnections();
      confirm.close();
      reject(Error('Relory setup approval expired.'));
    }, 180_000);
    confirm.once('close', () => clearTimeout(timer));
    confirm.once('error', reject);
    confirm.listen(0, '127.0.0.1', () => {
      const address = confirm.address();
      if (!address || typeof address === 'string') return;
      const browser = spawn('/usr/bin/open', [`http://127.0.0.1:${address.port}/#${capability}`], {
        stdio: 'ignore',
      });
      browser.on('error', () => {
        confirm.close();
        reject(Error('Browser setup unavailable.'));
      });
    });
  });
}
const xml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
async function scheduleUpdate(root: string, origin: string) {
  const installer = join(root, 'setup.mjs');
  const launchAgents = join(homedir(), 'Library', 'LaunchAgents');
  await mkdir(launchAgents, { recursive: true });
  const plist = join(launchAgents, launchLabel + '.plist');
  const args = [process.execPath, installer, 'update', origin]
    .map((a) => `<string>${xml(a)}</string>`)
    .join('');
  await replace(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>${launchLabel}</string><key>ProgramArguments</key><array>${args}</array><key>StartInterval</key><integer>86400</integer><key>RunAtLoad</key><true/></dict></plist>`,
  );
  const domain = `gui/${process.getuid!()}`;
  try {
    await execute('/bin/launchctl', ['bootstrap', domain, plist]);
  } catch {
    await execute('/bin/launchctl', ['print', domain + '/' + launchLabel]);
  }
}
type PendingExamplep = { username: string; displayName?: string; proof: string; token: string };
async function hasLiveManagedConnection(endpoint: string) {
  const connection = await loadNativeConnection(
    [endpoint],
    undefined,
    'com.relory.managed.v1',
  ).catch(() => undefined);
  if (!connection) return false;
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: {
      Authorization: `Bearer ${connection.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'relory-managed-setup', version: '1.0.0' },
      },
    }),
  });
  if (response.status === 401 || response.status === 403) return false;
  if (!response.ok || !(await response.json()).result?.protocolVersion)
    throw Error('Could not verify the existing Relory connection.');
  return true;
}
async function awaitApproval(origin: string) {
  const service = 'com.relory.pending-approval.v1';
  const account = hash(Buffer.from(origin));
  const saved = await keychainCommand([
    'find-generic-password',
    '-s',
    service,
    '-a',
    account,
    '-w',
  ]).catch(() => '');
  let pending: PendingExamplep;
  if (saved) {
    pending = JSON.parse(Buffer.from(saved.trim(), 'base64url').toString());
  } else {
    const input = createInterface({ input: process.stdin, output: process.stdout });
    const suggested = await execute('git', ['config', '--get', 'user.name'])
      .then(({ stdout }) => stdout.trim())
      .catch(() => '');
    const namePattern = /^[\p{L}\p{M} .’'-]{1,80}$/u;
    const example = namePattern.test(suggested) ? suggested : '';
    const { username, displayName } = await (async () => {
      const username = (await input.question('Work username: ')).trim();
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$/.test(username)) throw Error('Invalid username.');
      const label = example ? `Display name [${example}]: ` : 'Display name: ';
      const displayName = (await input.question(label)).trim() || example;
      if (!namePattern.test(displayName))
        throw Error('Enter a display name using letters and ordinary punctuation.');
      return { username, displayName };
    })().finally(() => input.close());
    pending = {
      username,
      displayName,
      proof: randomBytes(32).toString('base64url'),
      token: 'ctx_' + randomBytes(32).toString('base64url'),
    };
    const encoded = Buffer.from(JSON.stringify(pending)).toString('base64url');
    await keychainCommand(
      ['-i'],
      `add-generic-password -U -s ${service} -a ${account} -w ${encoded}\n`,
    );
    if (
      (
        await keychainCommand(['find-generic-password', '-s', service, '-a', account, '-w'])
      ).trim() !== encoded
    )
      throw Error('Could not save the access request in Keychain.');
  }
  const send = (path: string, body: unknown) =>
    fetch(origin + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const requested = await send('/enrollment/request', {
    username: pending.username,
    ...(pending.displayName ? { display_name: pending.displayName } : {}),
    proof: pending.proof,
  });
  if (!requested.ok) throw Error('Could not submit access request.');
  const data = await requested.json();
  if (!/^[0-9A-F]{10}$/.test(data.pairing_code)) throw Error('Invalid pairing response.');
  process.stdout.write(
    `Requested Relory access as ${pending.username}. Tell your operator this verification code: ${data.pairing_code}\n`,
  );
  const claim = {
    id: data.id,
    proof: pending.proof,
    credential_hash: hash(Buffer.from(pending.token)),
  };
  const until = Date.now() + 12 * 60_000;
  while (Date.now() < until) {
    const response = await send('/enrollment/claim', claim).catch(() => undefined);
    if (response && response.ok) {
      const { state } = await response.json();
      if (state === 'claimed') {
        const endpoint = origin + '/mcp';
        await storeNativeConnection(
          { url: endpoint, token: pending.token },
          [endpoint],
          undefined,
          'com.relory.managed.v1',
        );
        await keychainCommand(['delete-generic-password', '-s', service, '-a', account]);
        return true;
      }
      if (state === 'denied') {
        await keychainCommand(['delete-generic-password', '-s', service, '-a', account]);
        process.stdout.write('Your Relory access request was declined.\n');
        return false;
      }
    } else if (response && response.status < 500 && response.status !== 429) {
      process.stdout.write(
        'Relory could not activate this request. Ask your operator to review it and rerun the same command.\n',
      );
      return false;
    }
    await delay(10_000);
  }
  process.stdout.write('Still waiting for approval. Rerun the same command to resume.\n');
  return false;
}

async function install(root: string, origin: string, code?: string, requestAccess = false) {
  if (code !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(code))
    throw Error('Invalid setup command.');
  const available: Provider[] = [];
  for (const provider of providers) {
    try {
      await execute(provider, ['--version'], { timeout: 5000 });
      available.push(provider);
    } catch {
      process.stdout.write(`Skipping ${provider}. Its CLI is unavailable.\n`);
    }
  }
  if (!available.length) throw Error('Install a supported agent first.');
  const selected = await consent(available, origin);
  const claude = selected.includes('claude')
    ? await hasFullClaudePlugin()
        .then((installed) => ({ installed }))
        .catch(() => undefined)
    : undefined;
  const enableClaudeUpdates = () =>
    enableClaudeMarketplaceUpdates(
      process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
      origin,
    );
  if (!code && selected.length === 1 && claude?.installed) {
    await enableClaudeUpdates();
    process.stdout.write(
      'Relory marketplace auto-updates enabled for Claude Code. Start a new session.\n',
    );
    return;
  }
  await refreshRuntime(root, origin);
  const prepared = await preparePackages(root, origin, process.execPath);
  const endpoint = origin + '/mcp';
  const installer = join(root, 'setup.mjs');
  await replace(installer, await readFile(fileURLToPath(import.meta.url)));
  if (code) {
    const response = await fetch(origin + '/enrollment/redeem', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ invite: code }),
    });
    if (!response.ok) throw Error('The Relory invite expired or could not be redeemed.');
    const body = await response.json();
    const connection = validateNativeConnection({ url: body.mcp_url, token: body.token }, [
      endpoint,
    ]);
    await storeNativeConnection(connection, [endpoint], undefined, 'com.relory.managed.v1');
  } else if (requestAccess) {
    if (!(await hasLiveManagedConnection(endpoint)) && !(await awaitApproval(origin))) return;
  } else {
    await loadNativeConnection([endpoint], undefined, 'com.relory.managed.v1');
  }
  const run = (provider: Provider, args: string[]) =>
    new Promise<void>((ok, fail) => {
      const child = spawn(provider, args, { stdio: 'inherit' });
      child.once('error', fail);
      child.once('close', (status) => (status === 0 ? ok() : fail(Error('Client setup failed.'))));
    });
  let failed = false;
  for (const provider of selected) {
    try {
      const path = join(root, provider);
      if (provider === 'claude') {
        if (!claude) throw Error('Claude Code plugin inventory is unavailable.');
        if (!claude.installed) {
          await run(provider, [
            'plugin',
            'install',
            'relory-inbox',
            '--marketplace',
            path,
            '--scope',
            'user',
          ]);
        }
        await enableClaudeUpdates();
        process.stdout.write('Relory marketplace auto-updates enabled for Claude Code.\n');
      }
      if (provider === 'codex') {
        await run(provider, ['plugin', 'marketplace', 'add', path]);
        await run(provider, ['plugin', 'add', 'relory-inbox@' + channel]);
      }
      if (provider === 'gemini') await run(provider, ['extensions', 'link', path]);
      if (provider === 'pi') await run(provider, ['install', path]);
      if (provider === 'opencode') await configureOpenCode(prepared.opencodeCommand);
      process.stdout.write(
        `Installed in ${provider}. Start a new session to connect and review any native approvals.\n`,
      );
    } catch {
      failed = true;
      process.stderr.write(
        `${provider} setup needs attention. Check this client's configuration and install log.\n`,
      );
    }
  }
  try {
    await scheduleUpdate(root, origin);
    process.stdout.write('Daily Relory hook updates enabled.\n');
  } catch {
    failed = true;
    process.stderr.write('Relory could not register daily hook updates.\n');
  }
  if (failed) {
    process.stderr.write(
      `Retry client setup without a new invite: ${[process.execPath, installer, 'repair', origin].map(shellQuote).join(' ')}\n`,
    );
    process.exitCode = 1;
  }
}
// The update server and the credential service can fail independently.
export async function maintainManagedConnection(
  root: string,
  origin: string,
  refresh = refreshRuntime,
  renew = renewManagedConnection,
) {
  const [runtime, connection] = await Promise.allSettled([refresh(root, origin), renew(origin)]);
  if (runtime.status === 'rejected' || connection.status === 'rejected')
    throw Error('Relory maintenance incomplete.');
  return connection.value;
}

async function main() {
  const [, , mode, server, code] = process.argv;
  if (process.platform !== 'darwin' || Number(process.versions.node.split('.')[0]) < 22)
    throw Error('Relory setup requires macOS and Node 22 or later.');
  const origin = publicOrigin(server ?? '');
  const managedHome = join(homedir(), '.relory', 'managed');
  await mkdir(managedHome, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(managedHome);
  const root = join(managedHome, hash(Buffer.from(origin)).slice(0, 24));
  await mkdir(root, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(root);
  if (mode === 'update') {
    if ((await maintainManagedConnection(root, origin)) === 'renewed')
      process.stdout.write('Relory connection renewed.\n');
  } else if (mode === 'install' && code) await install(root, origin, code);
  else if (mode === 'request') await install(root, origin, undefined, true);
  else if (mode === 'repair') await install(root, origin);
  else throw Error('Use the setup command from People & agents.');
}
// macOS hands the bootstrap a path under /var or /tmp, while Node resolves
// those symlinks before setting import.meta.url.
if (
  process.argv[1] &&
  (await realpath(process.argv[1]).catch(() => undefined)) === fileURLToPath(import.meta.url)
)
  void main().catch(() => {
    process.stderr.write(
      'Relory setup or update did not complete. Check the invite, connection, and macOS Keychain.\n',
    );
    process.exitCode = 1;
  });
