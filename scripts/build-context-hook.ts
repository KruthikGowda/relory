import { build } from 'esbuild';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import process from 'node:process';

const outputs = [
  { entry: 'scripts/field-evidence-worker.ts', path: 'examples/hooks/field-evidence-worker.mjs' },
  {
    entry: 'scripts/field-evidence-worker.ts',
    path: 'integrations/native/plugins/relory/scripts/field-evidence-worker.mjs',
  },
  {
    entry: 'scripts/field-evidence-worker.ts',
    path: 'integrations/claude/relory/scripts/field-evidence-worker.mjs',
  },
  {
    entry: 'scripts/native-connection.ts',
    path: 'integrations/native/plugins/relory/scripts/connection.mjs',
  },
  {
    entry: 'scripts/native-setup.ts',
    path: 'integrations/native/plugins/relory/scripts/setup.mjs',
  },
  {
    entry: 'scripts/native-plugin-runtime.ts',
    path: 'integrations/native/plugins/relory/scripts/runtime.mjs',
  },
  {
    entry: 'scripts/source-protection.ts',
    path: 'integrations/native/plugins/relory/scripts/source-protection.mjs',
  },
  { entry: 'scripts/pi-package.ts', path: 'integrations/native/plugins/relory/scripts/pi.mjs' },
  { entry: 'scripts/source-protection.ts', path: 'examples/hooks/source-protection.mjs' },
  {
    entry: 'scripts/source-protection.ts',
    path: 'integrations/claude/relory/scripts/source-protection.mjs',
  },
  { entry: 'scripts/native-memory.ts', path: 'examples/hooks/native-memory.mjs' },
  { entry: 'examples/hooks/pi-lifecycle.ts', path: 'examples/hooks/pi-lifecycle.mjs' },
  {
    entry: 'scripts/claude-plugin-runtime.ts',
    path: 'integrations/claude/relory/scripts/runtime.mjs',
  },
  { entry: 'scripts/memory-checkpoint.ts', path: 'examples/hooks/memory-checkpoint.mjs' },
  { entry: 'scripts/pre-send-context-guard.ts', path: 'examples/hooks/context-guard.mjs' },
  { entry: 'scripts/pre-send-context-guard.ts', path: 'examples/hooks/cursor-context-guard.mjs' },
  { entry: 'scripts/pre-send-context-guard.ts', path: 'examples/hooks/copilot-context-guard.mjs' },
  { entry: 'examples/hooks/pi-context-guard.ts', path: 'examples/hooks/pi-context-guard.mjs' },
  {
    entry: 'examples/hooks/opencode-context-guard.ts',
    path: 'examples/hooks/opencode-context-guard.js',
  },
];
let stale = false;
const bundledPackages = { native: new Set<string>(), claude: new Set<string>() };

for (const output of outputs) {
  const native = output.path.startsWith('integrations/native/');
  const claude = output.path.startsWith('integrations/claude/');
  const result = await build({
    ...(native || claude || output.entry === 'scripts/field-evidence-worker.ts'
      ? {
          alias: { '@secretlint/node': resolve('scripts/bundled-secret-scanner.ts') },
          metafile: true,
        }
      : {}),
    entryPoints: [output.entry],
    outfile: output.path,
    bundle: true,
    minify:
      native ||
      [
        'scripts/native-connection.ts',
        'scripts/native-setup.ts',
        'scripts/native-plugin-runtime.ts',
        'scripts/pi-package.ts',
        'scripts/native-memory.ts',
        'scripts/field-evidence-worker.ts',
        'scripts/claude-plugin-runtime.ts',
        'examples/hooks/pi-lifecycle.ts',
      ].includes(output.entry),
    platform: 'node',
    format: 'esm',
    target: 'node22',
    legalComments: 'inline',
    banner: {
      js: "import { createRequire as makeHookRequire } from 'node:module';\nimport { fileURLToPath as hookFileURLToPath } from 'node:url';\nimport { dirname as hookDirname } from 'node:path';\nconst require = makeHookRequire(import.meta.url);\nconst __filename = hookFileURLToPath(import.meta.url);\nconst __dirname = hookDirname(__filename);",
    },
    write: false,
  });
  const generated = result.outputFiles[0]?.contents;
  if (!generated) throw new Error(`Hook build did not produce ${output.path}`);
  if ((native || claude) && result.metafile)
    for (const input of Object.keys(result.metafile.inputs)) {
      const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
      if (match) bundledPackages[native ? 'native' : 'claude'].add(match[1]!);
    }

  if (process.argv.includes('--write')) {
    await mkdir(dirname(output.path), { recursive: true });
    await writeFile(output.path, generated, { mode: 0o755 });
  } else {
    const current = await readFile(output.path).catch(() => Buffer.alloc(0));
    if (!current.equals(generated)) stale = true;
  }
}

for (const [platform, root] of [
  ['native', 'integrations/native/plugins/relory'],
  ['claude', 'integrations/claude/relory'],
] as const) {
  let notices =
    '# Bundled third-party notices\n\nThese notices accompany the bundled native runtimes.\n';
  for (const directory of [...bundledPackages[platform]].sort()) {
    const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
    let license = '';
    for (const file of (await readdir(directory))
      .filter((name) => /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/i.test(name))
      .sort()) {
      license += '\n' + (await readFile(resolve(directory, file), 'utf8'));
    }
    if (!license) throw new Error(`Missing bundled license: ${manifest.name}`);
    const normalizedLicense = license
      .replaceAll('\r\n', '\n')
      .trim()
      .replace(/[ \t]+$/gm, '');
    notices += `\n## ${manifest.name} ${manifest.version}\n\n${normalizedLicense}\n`;
  }
  const noticePath = root + '/THIRD_PARTY_NOTICES.md';
  if (process.argv.includes('--write')) await writeFile(noticePath, notices);
  else if ((await readFile(noticePath, 'utf8').catch(() => '')) !== notices) stale = true;
}

if (!process.argv.includes('--write')) {
  if (stale) {
    process.stderr.write('Standalone context hook bundle is stale; run npm run hook:build.\n');
    process.exitCode = 1;
  } else process.stdout.write('Standalone context hook bundles are current.\n');
}
