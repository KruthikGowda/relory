import { mkdir, readFile, writeFile, lstat, rename } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { assertSafe, readPrivateFile } from '../packages/security/src/index.js';

type Row = Record<string, unknown>;
export function withPiLifecycleSettings(value: Row): Row {
  if (value.extensions !== undefined && !Array.isArray(value.extensions))
    throw Error('Invalid extensions');
  const extensions = (value.extensions ?? []) as unknown[];
  if (extensions.includes('-builtin:mcp')) throw Error('Conflicting project MCP override');
  const packages = value.packages ?? [];
  if (!Array.isArray(packages)) throw Error('Invalid packages');
  const other = packages.filter(
    (p) =>
      p !== 'npm:pi-mcp-adapter' &&
      !(p && typeof p === 'object' && (p as Row).source === 'npm:pi-mcp-adapter'),
  );
  return {
    ...value,
    extensions: [...new Set([...extensions, '+builtin:mcp', './extensions/relory.mjs'])],
    packages: [
      ...other,
      {
        source: 'npm:pi-mcp-adapter',
        autoload: false,
        extensions: ['!**/*'],
        skills: [],
        prompts: [],
        themes: [],
      },
    ],
  };
}
export function piLifecycleExtensionSource(
  bundle: string,
  credential: string,
  workspace: string,
): string {
  return `import { readFile, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
const helper = new URL(${JSON.stringify(pathToFileURL(bundle).href)});
export default async (pi) => {
  const before = await lstat(helper);
  if (!before.isFile() || before.isSymbolicLink() || before.mode & 0o022 || before.size > 8 * 1024 * 1024 || (process.getuid && before.uid !== process.getuid())) throw Error("Unsafe Relory helper");
  const bytes = await readFile(helper);
  const after = await lstat(helper);
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes.length !== before.size) throw Error("Relory helper changed during load");
  const version = createHash("sha256").update(bytes).digest("hex");
  const { installPiLifecycle } = await import(helper.href + "?relory_build=" + version);
  return installPiLifecycle(pi, ${JSON.stringify(credential)}, ${JSON.stringify(workspace)});
};
`;
}
async function main() {
  const [workspaceArg, credentialArg] = process.argv.slice(2);
  if (!workspaceArg || !credentialArg) throw Error('Expected workspace and private credential');
  const workspace = resolve(workspaceArg),
    credential = resolve(credentialArg),
    dir = join(workspace, '.pi');
  const c = JSON.parse((await readPrivateFile(credential, 8192)).toString('utf8'));
  if (
    c.credential_type !== 'organization' ||
    !Number.isFinite(Date.parse(c.expires_at)) ||
    Date.parse(c.expires_at) <= Date.now()
  )
    throw Error('Invalid credential');
  const bundle = resolve('examples/hooks/pi-lifecycle.mjs');
  if (!(await lstat(bundle)).isFile()) throw Error('Missing built helper');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await mkdir(join(dir, 'extensions'), { recursive: true, mode: 0o700 });
  for (const p of [dir, join(dir, 'extensions')]) {
    const s = await lstat(p);
    if (s.isSymbolicLink() || s.uid !== process.getuid?.() || s.mode & 0o077)
      throw Error('Private native directory required');
  }
  const settings = join(dir, 'settings.json');
  let before: string | undefined;
  try {
    before = (await readPrivateFile(settings, 65536)).toString('utf8');
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') throw e;
  }
  const next = withPiLifecycleSettings(before ? JSON.parse(before) : {});
  const wrapper = join(dir, 'extensions/relory.mjs');
  const code = piLifecycleExtensionSource(bundle, credential, workspace);
  const legacyCode = `import { installPiLifecycle } from ${JSON.stringify(pathToFileURL(bundle).href)};\nexport default async (pi) => installPiLifecycle(pi, ${JSON.stringify(credential)}, ${JSON.stringify(workspace)});\n`;
  try {
    const info = await lstat(wrapper);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077)
      throw Error('Unsafe native extension');
    const prior = await readFile(wrapper, 'utf8');
    if (prior !== code && prior !== legacyCode) throw Error('Conflicting native Relory extension');
    if (prior === legacyCode)
      await writeFile(wrapper + '.relory-' + Date.now() + '.backup', prior, {
        flag: 'wx',
        mode: 0o600,
      });
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') throw e;
  }
  const temp = settings + '.' + randomUUID() + '.tmp';
  await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  if (before !== undefined && (await readFile(settings, 'utf8')) !== before)
    throw Error('Concurrent settings change');
  if (before !== undefined)
    await writeFile(settings + '.relory-' + Date.now() + '.backup', before, {
      flag: 'wx',
      mode: 0o600,
    });
  await writeFile(wrapper, code, { mode: 0o600 });
  await rename(temp, settings);
  // Preserve the URL-only legacy MCP registration through Pi's native client.
  const legacyFile = join(homedir(), '.pi/agent/mcp-adapter.json');
  const nativeFile = join(dir, 'mcp.json');
  try {
    await lstat(nativeFile);
  } catch (e) {
    if ((e as { code?: string }).code !== 'ENOENT') throw e;
    try {
      const legacy = JSON.parse(await readFile(legacyFile, 'utf8'));
      const servers: Row = {};
      for (const [name, entry] of Object.entries(legacy.mcpServers ?? {})) {
        if (name === 'relory' || !entry || typeof entry !== 'object') continue;
        const row = entry as Row;
        if (Object.keys(row).length !== 1 || typeof row.url !== 'string')
          throw Error('Legacy MCP needs separate migration', { cause: e });
        const u = new URL(row.url);
        if (u.username || u.password || u.search || u.hash)
          throw Error('Legacy URL needs private review', { cause: e });
        await assertSafe(row);
        servers[name] = { url: row.url };
      }
      await writeFile(nativeFile, JSON.stringify({ mcpServers: servers }, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
    } catch {
      process.stdout.write(
        'Legacy adapter connector was not migrated; its original configuration is preserved.\n',
      );
    }
  }
  const gitPath = execFileSync(
    'git',
    ['-C', workspace, 'rev-parse', '--git-path', 'info/exclude'],
    { encoding: 'utf8' },
  ).trim();
  const exclude = resolve(workspace, gitPath);
  await mkdir(dirname(exclude), { recursive: true });
  let text = await readFile(exclude, 'utf8').catch(() => '');
  for (const item of [
    '/.pi/settings.json',
    '/.pi/mcp.json',
    '/.pi/extensions/relory.mjs',
    '/.pi/extensions/relory.mjs.relory-*.backup',
    '/.pi/settings.json.relory-*.backup',
  ])
    if (!text.split('\n').includes(item)) text += '\n' + item + '\n';
  await writeFile(exclude, text);
  process.stdout.write(
    'Native Pi lifecycle configured locally. Review project trust with /trust before normal use; no global package, token or permission changed.\n',
  );
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void main().catch(() => {
    process.stderr.write('Pi lifecycle setup failed; private details withheld.\n');
    process.exitCode = 1;
  });
