import { constants } from 'node:fs';
import { open, readFile, lstat, mkdir, mkdtemp, writeFile, rm, rename } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
const exec = promisify(execFile);
export const nativeReleaseFiles = [
  '.agents/plugins/marketplace.json',
  'package.json',
  ...[
    '.codex-plugin/plugin.json',
    '.mcp.json',
    'hooks/hooks.json',
    'onboarding/SKILL.md',
    'assets/icon.png',
    'README.md',
    'PRIVACY.md',
    'THIRD_PARTY_NOTICES.md',
    'scripts/approved-endpoints.json',
    'scripts/connection.mjs',
    'scripts/setup.mjs',
    'scripts/runtime.mjs',
    'scripts/native-memory.mjs',
    'scripts/source-protection.mjs',
    'scripts/field-evidence-worker.mjs',
    'scripts/pi.mjs',
  ].map((p) => 'plugins/relory/' + p),
] as const;

export async function buildNativePackageRelease(sourceRoot: string, outputDirectory: string) {
  const stage = await mkdtemp(join(tmpdir(), 'relory-native-release-'));
  const source = resolve(sourceRoot),
    out = resolve(outputDirectory);
  const git = async (cwd: string, args: string[]) =>
    exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'Relory distribution',
        GIT_AUTHOR_EMAIL: 'distribution@relory.invalid',
        GIT_COMMITTER_NAME: 'Relory distribution',
        GIT_COMMITTER_EMAIL: 'distribution@relory.invalid',
        GIT_AUTHOR_DATE: '2026-11-16T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-11-16T00:00:00Z',
      },
    });
  try {
    const tree = join(stage, 'source');
    await mkdir(tree);
    const hashes: Record<string, string> = {};
    for (const name of nativeReleaseFiles) {
      let parent = source;
      if (!(await lstat(parent)).isDirectory()) throw Error('Invalid package source');
      for (const part of name.split('/').slice(0, -1)) {
        parent = join(parent, part);
        if (!(await lstat(parent)).isDirectory()) throw Error('Invalid package source');
      }
      const file = await open(join(source, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      let data: Buffer;
      try {
        const s = await file.stat();
        if (!s.isFile() || s.size > 5 * 1024 * 1024) throw Error('Invalid package source');
        data = await file.readFile();
      } finally {
        await file.close();
      }
      if (/ctx_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/.test(data.toString('utf8')))
        throw Error('Credential in package');
      hashes[name] = createHash('sha256').update(data).digest('hex');
      const target = join(tree, name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data, { flag: 'wx', mode: 0o644 });
    }
    const readJson = async (name: string) => JSON.parse(await readFile(join(tree, name), 'utf8'));
    const manifest = await readJson('plugins/relory/.codex-plugin/plugin.json');
    const pi = await readJson('package.json');
    const endpoints = await readJson('plugins/relory/scripts/approved-endpoints.json');
    const mcp = await readJson('plugins/relory/.mcp.json');
    const endpoint = new URL(endpoints[0]);
    if (
      !/^\d+\.\d+\.\d+$/.test(manifest.version) ||
      pi.version !== manifest.version ||
      manifest.name !== 'relory' ||
      pi.pi.extensions.length !== 1 ||
      endpoints.length !== 1 ||
      endpoints[0] !== mcp.mcpServers.relory.url ||
      endpoint.protocol !== 'https:' ||
      endpoint.pathname !== '/mcp' ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      mcp.mcpServers.relory.http_headers_helper !==
        `node "${'${CODEX_HOME:-$HOME/.codex}'}/plugins/cache/relory-team-native/relory/${manifest.version}/scripts/connection.mjs" headers`
    )
      throw Error('Inconsistent native release');
    const name = `relory-native-${manifest.version}.git`,
      bare = join(stage, name);
    await git(tree, ['init', '-b', 'main']);
    await git(tree, ['add', '--', ...nativeReleaseFiles]);
    await git(tree, ['commit', '-m', `Relory native ${manifest.version}`]);
    await git(stage, ['init', '--bare', '--initial-branch=main', bare]);
    await git(tree, ['push', bare, 'main']);
    // One pack avoids dozens of loose-object HTTP requests and the dashboard's
    // existing rate limit during concurrent native installs. Keep that limit intact.
    await git(bare, ['repack', '-ad']);
    await git(bare, ['prune-packed']);
    await git(bare, ['update-server-info']);
    const commit = (await git(tree, ['rev-parse', 'HEAD'])).stdout.trim();
    await mkdir(out, { recursive: true });
    // Immutable version: replacing an already published source is forbidden.
    await rename(bare, join(out, name));
    await writeFile(
      join(out, `${name}.release.json`),
      JSON.stringify({ version: manifest.version, commit, files: hashes }, null, 2) + '\n',
      { flag: 'wx' },
    );
    return { version: manifest.version, commit, path: join(out, name), files: hashes };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void buildNativePackageRelease(
    process.argv[2] ?? 'integrations/native',
    process.argv[3] ?? '.local/native-release',
  )
    .then((r) => process.stdout.write(JSON.stringify(r) + '\n'))
    .catch(() => {
      process.stderr.write(
        'Native release failed. Check package validation and choose an unused version/output.\n',
      );
      process.exitCode = 1;
    });
}
