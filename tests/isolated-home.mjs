import { lstatSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import process from 'node:process';
import { basename, isAbsolute } from 'node:path';

const directory = process.env.RELORY_TEST_PRIVATE_HOME;
if (!directory || !isAbsolute(directory) || !basename(directory).startsWith('relory-vitest-')) {
  throw new Error('Isolated Relory test home is unavailable');
}
const attributes = lstatSync(directory);
if (
  !attributes.isDirectory() ||
  attributes.uid !== process.getuid?.() ||
  (attributes.mode & 0o077) !== 0
) {
  throw new Error('Isolated Relory test home must be an owner-only directory');
}

os.homedir = () => directory;
syncBuiltinESMExports();
