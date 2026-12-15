import { open, lstat, mkdir, mkdtemp, writeFile, rm, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
const exec = promisify(execFile);
export const pluginReleaseFiles = [
  '.claude-plugin/plugin.json',
  '.claude-plugin/icon.png',
  '.mcp.json',
  'hooks/hooks.json',
  'scripts/runtime.mjs',
  'scripts/source-protection.mjs',
  'scripts/field-evidence-worker.mjs',
  'scripts/approved-endpoints.json',
  'README.md',
  'PRIVACY.md',
  'THIRD_PARTY_NOTICES.md',
] as const;
function endpoint(value: string) {
  const u = new URL(value);
  if (
    u.protocol !== 'https:' ||
    u.pathname !== '/mcp' ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw Error('Invalid release endpoint');
  return u;
}
async function readSource(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = await file.stat();
    if (!s.isFile() || s.size > 5 * 1024 * 1024) throw Error('Invalid plugin source');
    return await file.readFile();
  } finally {
    await file.close();
  }
}
export async function buildClaudePluginRelease(
  sourceRoot: string,
  outputDirectory: string,
  mcpUrl: string,
) {
  const url = endpoint(mcpUrl),
    source = resolve(sourceRoot),
    out = resolve(outputDirectory);
  if (!(await lstat(source)).isDirectory()) throw Error('Invalid plugin source');
  const stage = await mkdtemp(join(tmpdir(), 'relory-plugin-release-'));
  try {
    for (const name of pluginReleaseFiles) {
      let parent = source;
      for (const part of name.split('/').slice(0, -1)) {
        parent = join(parent, part);
        // O_NOFOLLOW covers the leaf only. Reject symlinked parent directories
        // too, so an allowlisted filename cannot escape the reviewed source.
        if (!(await lstat(parent)).isDirectory()) throw Error('Invalid plugin source');
      }
      const target = join(stage, name);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, await readSource(join(source, name)), { flag: 'wx', mode: 0o600 });
    }
    const manifest = JSON.parse(
      (await readSource(join(stage, '.claude-plugin/plugin.json'))).toString('utf8'),
    );
    if (
      manifest.name !== 'relory' ||
      !/^\d+\.\d+\.\d+$/.test(manifest.version) ||
      manifest.userConfig?.api_token?.sensitive !== true ||
      Object.hasOwn(manifest.userConfig.api_token, 'default')
    )
      throw Error('Invalid release manifest');
    manifest.userConfig.mcp_url.default = url.href;
    manifest.userConfig.mcp_url.options = [url.href];
    manifest.privacyPolicyUrl = url.origin + '/plugins/privacy.md';
    await writeFile(
      join(stage, '.claude-plugin/plugin.json'),
      JSON.stringify(manifest, null, 2) + '\n',
      { mode: 0o600 },
    );
    await writeFile(
      join(stage, 'scripts/approved-endpoints.json'),
      JSON.stringify([url.href]) + '\n',
      { mode: 0o600 },
    );
    const zipName = `relory-${manifest.version}.zip`,
      zip = join(stage, zipName);
    // Exact allowlist; no repository traversal, npm fetch or installation scripts.
    const py =
      "import sys,zipfile,pathlib,json\nroot=pathlib.Path(sys.argv[1]); output=sys.argv[2]; names=json.loads(sys.argv[3])\nwith zipfile.ZipFile(output,'w',compression=zipfile.ZIP_DEFLATED) as z:\n for name in sorted(names):\n  info=zipfile.ZipInfo(name,(2026,1,1,0,0,0));info.compress_type=zipfile.ZIP_DEFLATED;info.external_attr=0o100644<<16;z.writestr(info,(root/name).read_bytes())\n";
    await exec('python3', ['-c', py, stage, zip, JSON.stringify(pluginReleaseFiles)], {
      timeout: 15000,
      maxBuffer: 1024,
    });
    const bytes = await readSource(zip),
      sha = createHash('sha256').update(bytes).digest('hex');
    const catalog = {
      name: 'relory-team',
      owner: { name: 'Relory' },
      plugins: [
        {
          name: 'relory',
          version: manifest.version,
          description: manifest.description,
          source: { source: 'archive', url: url.origin + '/plugins/' + zipName, sha256: sha },
        },
      ],
    };
    await mkdir(out, { recursive: true, mode: 0o700 });
    const files = [
      [zipName, bytes],
      ['privacy.md', await readSource(join(stage, 'PRIVACY.md'))],
      ['marketplace.json', Buffer.from(JSON.stringify(catalog, null, 2) + '\n')],
    ] as const;
    // Publish the catalog last, so it never points to a partially written archive.
    for (const [name, data] of files) {
      const temp = join(out, '.' + randomUUID() + '.tmp');
      await writeFile(temp, data, { flag: 'wx', mode: 0o600 });
      await rename(temp, join(out, name));
    }
    return {
      version: manifest.version,
      sha256: sha,
      bytes: bytes.length,
      archive: join(out, zipName),
      catalog: join(out, 'marketplace.json'),
      install_source: url.origin + '/plugins/marketplace.json',
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [url, out] = process.argv.slice(2);
  if (!url || !out) {
    process.stderr.write('Expected approved HTTPS MCP URL and plugin output directory.\n');
    process.exitCode = 1;
  } else
    void buildClaudePluginRelease('integrations/claude/relory', out, url)
      .then((r) => process.stdout.write(JSON.stringify(r) + '\n'))
      .catch(() => {
        process.stderr.write('Plugin release failed; source and configuration details withheld.\n');
        process.exitCode = 1;
      });
}
