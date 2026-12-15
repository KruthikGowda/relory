import { defineConfig } from 'vite';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
export default defineConfig({
  plugins: [
    {
      name: 'relory-teammate-installers',
      apply: 'build',
      async generateBundle() {
        const script = (name: string) =>
          fileURLToPath(new URL('../../scripts/' + name, import.meta.url));
        const setup = await build({
          entryPoints: [script('team-installer.ts')],
          bundle: true,
          platform: 'node',
          format: 'esm',
          target: 'node22',
          write: false,
        });
        const runtime = await build({
          entryPoints: [script('team-runtime.ts')],
          bundle: true,
          minify: true,
          platform: 'node',
          format: 'esm',
          target: 'node22',
          write: false,
          alias: { '@secretlint/node': script('bundled-secret-scanner.ts') },
          banner: {
            js: "import { createRequire as makeHookRequire } from 'node:module'; import { fileURLToPath as hookFileURLToPath } from 'node:url'; import { dirname as hookDirname } from 'node:path'; const require = makeHookRequire(import.meta.url); const __filename = hookFileURLToPath(import.meta.url); const __dirname = hookDirname(__filename);",
          },
        });
        const bytes = runtime.outputFiles[0]!.contents;
        if (bytes.length > 8 * 1024 * 1024) throw Error('Managed runtime exceeds download limit');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const loader = await build({
          entryPoints: [script('managed-runtime-loader.ts')],
          bundle: true,
          platform: 'node',
          format: 'esm',
          target: 'node22',
          write: false,
          define: { __RELORY_RUNTIME_SHA256__: JSON.stringify(sha256) },
        });
        if (loader.outputFiles[0]!.contents.length > 1024 * 1024)
          throw Error('Managed loader exceeds legacy limit');
        this.emitFile({
          type: 'asset',
          fileName: 'relory-setup.mjs',
          source: setup.outputFiles[0]!.contents,
        });
        this.emitFile({
          type: 'asset',
          fileName: 'relory-runtime.mjs',
          source: loader.outputFiles[0]!.contents,
        });
        this.emitFile({ type: 'asset', fileName: 'relory-runtime-bundle.mjs', source: bytes });
      },
    },
  ],
  build: {
    rolldownOptions: {
      onwarn(warning, warn) {
        // Client-only application: React Server Component directives do not apply.
        if (warning.code === 'MODULE_LEVEL_DIRECTIVE') return;
        warn(warning);
      },
    },
  },
});
