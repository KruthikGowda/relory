import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { extractFieldEvidence } from '../scripts/local-field-evidence.js';

const run = promisify(execFile);
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'relory-field-')));
  const git = (...args: string[]) => run('git', args, { cwd: root });
  await git('init', '-q');
  const files: Record<string, string> = {
    'model.ts': 'export interface Item { key: string }\n',
    'query.ts': 'export function useQuery() { return 1 }\n',
    'consumer.ts': [
      "import type { Item } from './model.js';",
      "import { useQuery as shared } from './query.js';",
      'export function read(item: Item, index: keyof Item) {',
      '  const { key } = item;',
      '  const alias = shared;',
      "  return [item.key, item['key'], item[index], shared(), key, alias()];",
      '}',
      'function shadow(shared: () => number, item: { key: string }) { return [shared(), item.key]; }',
      "import '../../outside.js';",
      "import './missing.js';",
    ].join('\n'),
    'broken.ts': 'export const broken = ;\n',
  };
  await Promise.all(Object.entries(files).map(([file, body]) => writeFile(join(root, file), body)));
  await git('add', '.');
  await git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'fixture',
  );
  return {
    root,
    git,
    request: {
      root,
      revision: 'HEAD',
      field: { file: 'model.ts', owner: 'Item', name: 'key' },
      hook: { file: 'query.ts', name: 'useQuery' },
    },
  };
}

test('resolves direct references by declaration and reports incomplete coverage', async () => {
  const { root, request } = await fixture();
  try {
    const result = await extractFieldEvidence(request);
    expect(result.witnesses).toEqual([
      { file: 'consumer.ts', line: 6, symbol: 'Item.key', kind: 'field-reference' },
      { file: 'consumer.ts', line: 6, symbol: 'useQuery', kind: 'hook-call' },
    ]);
    expect(result.coverage.complete).toBe(false);
    expect(result.coverage.gaps).toEqual(
      expect.arrayContaining([
        { file: 'broken.ts', line: 1, reason: 'parse-error' },
        { file: 'consumer.ts', line: 4, reason: 'indirect-reference' },
        { file: 'consumer.ts', line: 5, reason: 'indirect-reference' },
        { file: 'consumer.ts', line: 6, reason: 'dynamic-access' },
        { file: 'consumer.ts', line: 9, reason: 'outside-root' },
        { file: 'consumer.ts', line: 10, reason: 'unresolved-import' },
      ]),
    );
    expect(JSON.stringify(result)).not.toContain('return [');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('uses committed blobs and rejects escaping selectors or malformed declarations', async () => {
  const { root, request, git } = await fixture();
  try {
    await writeFile(join(root, 'consumer.ts'), 'export const changed = 1;');
    expect((await extractFieldEvidence(request)).witnesses.length).toBe(2);
    await expect(
      extractFieldEvidence({ ...request, field: { ...request.field, file: '../model.ts' } }),
    ).rejects.toThrow('Invalid evidence request');
    await expect(extractFieldEvidence({ ...request, revision: '--help' })).rejects.toThrow(
      'Invalid evidence request',
    );
    await writeFile(join(root, 'model.ts'), 'export interface Item { key: }');
    await git('add', 'model.ts');
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'broken',
    );
    await expect(extractFieldEvidence(request)).rejects.toThrow(
      'Evidence declaration cannot be parsed',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('limits analysis to multiple path prefixes and reports omitted sources and imports', async () => {
  const { root, request, git } = await fixture();
  try {
    await mkdir(join(root, 'packages/shared'), { recursive: true });
    await mkdir(join(root, 'views/detail'), { recursive: true });
    await writeFile(
      join(root, 'packages/shared/model.ts'),
      'export interface Item { key: string }',
    );
    await writeFile(join(root, 'packages/shared/query.ts'), 'export const useQuery = () => 1;');
    await writeFile(
      join(root, 'views/detail/view.ts'),
      [
        "import type { Item } from '../../packages/shared/model.js';",
        "import { useQuery } from '../../packages/shared/query.js';",
        "import type { Other } from '../../other.js';",
        'function view(item: Item) { return [item.key, useQuery()]; }',
      ].join('\n'),
    );
    await writeFile(join(root, 'other.ts'), 'export interface Other {}');
    await git('add', '.');
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'scoped',
    );
    const scoped = {
      ...request,
      prefixes: ['packages/shared', 'views/detail'],
      field: { file: 'packages/shared/model.ts', owner: 'Item', name: 'key' },
      hook: { file: 'packages/shared/query.ts', name: 'useQuery' },
    };
    const result = await extractFieldEvidence(scoped);
    expect(result.coverage.filesExamined).toBe(3);
    expect(result.coverage.filesOutsideScope).toBe(5);
    expect(result.coverage.prefixes).toEqual(['packages/shared', 'views/detail']);
    expect(result.witnesses).toHaveLength(2);
    expect(result.coverage.gaps).toContainEqual({
      file: 'views/detail/view.ts',
      line: 3,
      reason: 'unresolved-import',
    });
    await expect(extractFieldEvidence({ ...scoped, prefixes: ['views/detail'] })).rejects.toThrow(
      'Evidence declarations outside scope',
    );
    await expect(extractFieldEvidence({ ...scoped, prefixes: ['../packages'] })).rejects.toThrow(
      'Invalid evidence request',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('caps witnesses and reports omitted occurrences', async () => {
  const { root, request, git } = await fixture();
  try {
    await writeFile(
      join(root, 'consumer.ts'),
      [
        "import type { Item } from './model.js';",
        'function read(item: Item) {',
        ...Array.from({ length: 1002 }, () => 'item.key;'),
        '}',
      ].join('\n'),
    );
    await git('add', 'consumer.ts');
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'many',
    );
    const result = await extractFieldEvidence(request);
    expect(result.witnesses).toHaveLength(1000);
    expect(result.coverage.omittedWitnesses).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolves approved exact module mappings through export-star barrels', async () => {
  const { root, request, git } = await fixture();
  try {
    const view = 'views/(project)/[id]/index.tsx';
    await mkdir(join(root, 'views/(project)/[id]'), { recursive: true });
    await rename(join(root, 'consumer.ts'), join(root, view));
    await writeFile(
      join(root, 'barrel.ts'),
      "export * from './query.js';\nexport * from './model.js';\n",
    );
    await writeFile(
      join(root, view),
      [
        "import type { Item } from '@fixture/shared';",
        "import { useQuery as shared } from '@fixture/shared';",
        'function read(item: Item) { return [item.key, shared()]; }',
        "import 'unmapped-package';",
      ].join('\n'),
    );
    await git('add', '.');
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'barrel',
    );
    const without = await extractFieldEvidence(request);
    expect(without.witnesses).toHaveLength(0);
    const result = await extractFieldEvidence({
      ...request,
      modulePaths: { '@fixture/shared': 'barrel.ts' },
    });
    expect(result.witnesses).toEqual([
      { file: view, line: 3, symbol: 'Item.key', kind: 'field-reference' },
      { file: view, line: 3, symbol: 'useQuery', kind: 'hook-call' },
    ]);
    expect(result.coverage.gaps).toContainEqual({
      file: view,
      line: 4,
      reason: 'unresolved-import',
    });
    expect(result.coverage.gaps).not.toContainEqual({
      file: view,
      line: 1,
      reason: 'unresolved-import',
    });
    await expect(
      extractFieldEvidence({ ...request, modulePaths: { '@fixture/*': 'barrel.ts' } }),
    ).rejects.toThrow('Invalid evidence request');
    await expect(
      extractFieldEvidence({ ...request, modulePaths: { '@fixture/shared': '../barrel.ts' } }),
    ).rejects.toThrow('Invalid evidence request');
    await expect(
      extractFieldEvidence({
        ...request,
        prefixes: ['model.ts', 'query.ts'],
        modulePaths: { '@fixture/shared': 'barrel.ts' },
      }),
    ).rejects.toThrow('Module mapping outside scope');
    await expect(
      extractFieldEvidence({ ...request, modulePaths: { '@fixture/shared': 'absent.ts' } }),
    ).rejects.toThrow('Module mapping unavailable');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
