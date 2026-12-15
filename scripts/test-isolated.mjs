import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
const preload = fileURLToPath(new URL('../tests/isolated-home.mjs', import.meta.url));
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'relory-vitest-')));
try {
  const nodeOptions = [process.env.NODE_OPTIONS, '--import=' + JSON.stringify(preload)]
    .filter(Boolean)
    .join(' ');
  const result = spawnSync(process.execPath, [vitest, 'run', ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: {
      ...process.env,
      RELORY_TEST_PRIVATE_HOME: directory,
      NODE_OPTIONS: nodeOptions,
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(directory, { recursive: true });
}
