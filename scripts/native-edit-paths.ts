import { isAbsolute, relative, resolve, sep } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { assertSafe, normalizePaths } from '../packages/security/src/index.js';

export class NativeEditMappingLimit extends Error {}

/** Only path headers are selected. Hunk text is never a coordination payload. */
export function extractNativeEditPaths(name: unknown, input: unknown): string[] {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  if (name === 'Edit' || name === 'Write') {
    if (typeof value.file_path !== 'string') throw Error('Invalid native edit path');
    return [value.file_path];
  }
  const patch = typeof input === 'string' ? input : (value.command ?? value.patch ?? value.input);
  if (name !== 'apply_patch' || typeof patch !== 'string' || Buffer.byteLength(patch) > 1048576)
    throw Error('Invalid native patch');
  const lines = patch.replaceAll('\r\n', '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch')
    throw Error('Invalid native patch envelope');
  const paths: string[] = [];
  let section: 'Add' | 'Update' | 'Delete' | undefined;
  let moved = false;
  for (const line of lines) {
    const file = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (file) {
      section = file[1] as typeof section;
      paths.push(file[2]!);
      moved = false;
    } else if (line.startsWith('*** Move to: ')) {
      if (section !== 'Update' || moved) throw Error('Invalid native rename');
      paths.push(line.slice('*** Move to: '.length));
      moved = true;
    } else if (
      !section ||
      (section === 'Delete' && line !== '') ||
      (section === 'Add' && !line.startsWith('+')) ||
      (section === 'Update' &&
        ![' ', '+', '-'].includes(line[0] ?? '') &&
        !line.startsWith('@@') &&
        line !== '*** End of File' &&
        line !== '')
    ) {
      throw Error('Unsupported native patch syntax');
    }
  }
  const unique = [...new Set(paths)];
  if (!unique.length) throw Error('Empty native edit');
  if (unique.length > 20) throw new NativeEditMappingLimit('Native edit path limit');
  return unique;
}

export async function checkedNativeEditPaths(cwd: string, name: unknown, input: unknown) {
  if (resolve(cwd) !== cwd || (await realpath(cwd)) !== cwd)
    throw Error('Invalid native workspace');
  const paths: string[] = [];
  for (const path of extractNativeEditPaths(name, input)) {
    if (!path || path.includes('\0') || path.includes('\\')) throw Error('Unsafe native path');
    const full = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
    const local = relative(cwd, full);
    if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local))
      throw Error('Native edit outside workspace');
    // Refuse lexical traversal even when resolve() would fold it back inside the root.
    if (path.split('/').some((part) => part === '..' || part === '.'))
      throw Error('Unsafe native path');
    let parent = cwd;
    for (const part of local.split(sep)) {
      parent = resolve(parent, part);
      try {
        const stat = await lstat(parent);
        if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1))
          throw Error('Linked native edit path');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
    }
    paths.push(local.split(sep).join('/'));
  }
  // Screen literal names before conservative directory coverage can conceal a sensitive name.
  await assertSafe({ paths });
  const covered = paths.map((path) => {
    // Next.js uses literal brackets. Preserve the server's wildcard prohibition and
    // cover the edit by its nearest valid ancestor instead of sending a pattern.
    normalizePaths([path.replaceAll('[', '_').replaceAll(']', '_')]);
    const parts = path.split('/');
    const dynamic = parts.findIndex((part) => /[[\]]/.test(part));
    if (dynamic === 0) throw new NativeEditMappingLimit('No bounded literal ancestor');
    return dynamic < 0 ? path : parts.slice(0, dynamic).join('/');
  });
  const clean = normalizePaths(covered);
  if (clean.some((path) => path.length > 256 || /[\r\n\t]/.test(path)))
    throw Error('Unsafe native path');
  await assertSafe({ paths: clean });
  return clean;
}
