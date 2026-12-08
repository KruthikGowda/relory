import { defineConfig } from 'vite';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
export default defineConfig({
  plugins: [
    {
      name: 'relory-teammate-installers',
      apply: 'build',
      async generateBundle() {
        for (const [entry, fileName] of [
          ['team-installer.ts', 'relory-setup.mjs'],
          ['team-runtime.ts', 'relory-runtime.mjs'],
        ] as const) {
          const result = await build({
            entryPoints: [fileURLToPath(new URL('../../scripts/' + entry, import.meta.url))],
            bundle: true,
            platform: 'node',
            format: 'esm',
            target: 'node22',
            write: false,
          });
          this.emitFile({ type: 'asset', fileName, source: result.outputFiles[0]!.contents });
        }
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
