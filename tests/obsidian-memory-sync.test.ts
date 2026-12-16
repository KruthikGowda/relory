import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  parseSyncReply,
  projectCache,
  renderReloryRecord,
} from '../scripts/obsidian-memory-sync.js';

const now = Date.parse('2026-12-01T00:00:00Z');
const project = { id: randomUUID(), name: 'Test project' };
const candidate = { id: randomUUID(), project_id: project.id, version: 1 };
const body = {
  id: candidate.id,
  provider_project_id: project.id,
  version: 1,
  provenance: 'agent_proposal',
  state: 'accepted',
  kind: 'observation',
  title: 'A project decision',
  content: 'Initial project decision',
  evidence_status: 'unverified',
  expires_at: new Date(now + 86_400_000).toISOString(),
};
const relative = join(project.id, candidate.id + '.md');

async function fixture() {
  const temp = await mkdtemp(join(tmpdir(), 'relory-obsidian-'));
  const vault = join(temp, 'vault');
  await mkdir(vault, { mode: 0o700 });
  return {
    vault,
    state: join(temp, 'state.json'),
    imported: join(vault, 'relory', relative),
    edit: join(vault, 'relory-edits', relative),
    done: () => rm(temp, { recursive: true, force: true }),
  };
}

test('authenticated replacements, withdrawal, and transient outages preserve local edits', async () => {
  const f = await fixture();
  try {
    expect(
      (await projectCache(f.vault, f.state, [project], [candidate], async () => body, now))
        .imported,
    ).toBe(1);
    await writeFile(f.edit, 'Local correction', { mode: 0o600 });
    const next = { ...candidate, version: 2 };
    await projectCache(
      f.vault,
      f.state,
      [project],
      [next],
      async () => ({ ...body, version: 2, content: 'Revised decision' }),
      now + 1,
    );
    expect(await readFile(f.imported, 'utf8')).toContain('Revised decision');
    await projectCache(f.vault, f.state, undefined, undefined, async () => undefined, now + 60_000);
    expect(await readFile(f.imported, 'utf8')).toContain('Revised decision');
    await projectCache(f.vault, f.state, [], undefined, async () => undefined, now + 120_000);
    await expect(readFile(f.imported, 'utf8')).rejects.toHaveProperty('code', 'ENOENT');
    expect(await readFile(f.edit, 'utf8')).toBe('Local correction');
  } finally {
    await f.done();
  }
});

test('wrong project, withheld content, source records, and expired records cannot populate the cache', async () => {
  const f = await fixture();
  try {
    for (const dangerous of [
      undefined,
      { ...body, provider_project_id: randomUUID() },
      { ...body, provenance: 'gitlab_source' },
      { ...body, expires_at: new Date(now).toISOString() },
    ]) {
      expect(renderReloryRecord(candidate, project, dangerous, now)).toBeUndefined();
    }
    await projectCache(f.vault, f.state, [project], [candidate], async () => body, now);
    await projectCache(
      f.vault,
      f.state,
      undefined,
      undefined,
      async () => undefined,
      now + 3_600_000,
    );
    await expect(readFile(f.imported, 'utf8')).rejects.toHaveProperty('code', 'ENOENT');
  } finally {
    await f.done();
  }
});

test('literal remote Markdown cannot break out into Obsidian embeds', () => {
  const attack = '`````\n![[private.md]]\n<img src="https://example.com/track">';
  const note = renderReloryRecord(
    candidate,
    project,
    { ...body, title: ']] ![[private.md]]', content: attack },
    now,
  );
  expect(note?.title).toBe('private.md');
  expect(note?.markdown).toContain('\n``````\n' + attack + '\n``````\n');
});

test('a symlinked cache directory is rejected', async () => {
  const f = await fixture();
  try {
    await symlink(tmpdir(), join(f.vault, 'relory'));
    await expect(
      projectCache(f.vault, f.state, [project], [candidate], async () => body, now),
    ).rejects.toThrow();
  } finally {
    await f.done();
  }
});

test('known records revalidate without inventory and preserve personal edits on withdrawal', async () => {
  const f = await fixture();
  try {
    await projectCache(f.vault, f.state, [project], [candidate], async () => body, now);
    await writeFile(f.edit, 'Local correction', { mode: 0o600 });
    const recheck = now + 30 * 60_000;
    const revised = await projectCache(
      f.vault,
      f.state,
      [project],
      undefined,
      async (requested) => {
        expect(requested.id).toBe(candidate.id);
        return { ...body, version: 2, content: 'Updated decision' };
      },
      recheck,
    );
    expect(revised).toMatchObject({ imported: 1, remaining: 0, interrupted: false });
    expect(await readFile(f.imported, 'utf8')).toContain('Updated decision');
    const withdrawn = await projectCache(
      f.vault,
      f.state,
      [project],
      undefined,
      async () => undefined,
      recheck + 30 * 60_000,
    );
    expect(withdrawn.imported).toBe(0);
    await expect(readFile(f.imported, 'utf8')).rejects.toHaveProperty('code', 'ENOENT');
    expect(await readFile(f.edit, 'utf8')).toBe('Local correction');
  } finally {
    await f.done();
  }
});

test('failed revalidation retains only bounded cache and never accepts mismatched identities', async () => {
  const f = await fixture();
  try {
    await projectCache(f.vault, f.state, [project], [candidate], async () => body, now);
    const recheck = now + 30 * 60_000;
    const failed = await projectCache(
      f.vault,
      f.state,
      [project],
      undefined,
      async () => {
        throw Error('unavailable');
      },
      recheck,
    );
    expect(failed.interrupted).toBe(true);
    expect(await readFile(f.imported, 'utf8')).toContain(body.content);
    await projectCache(
      f.vault,
      f.state,
      [project],
      undefined,
      async () => ({ ...body, id: randomUUID(), version: 2 }),
      recheck + 1,
    );
    await expect(readFile(f.imported, 'utf8')).rejects.toHaveProperty('code', 'ENOENT');
  } finally {
    await f.done();
  }
});

test('MCP read denials evict while service failures remain transient', () => {
  const reply = (code: string) => ({
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ schema_version: 1, status: 'error', code }) }],
  });
  for (const code of ['NOT_FOUND', 'FORBIDDEN', 'CONTEXT_WITHHELD']) {
    expect(parseSyncReply('read_context', reply(code))).toBeUndefined();
    expect(() => parseSyncReply('list_projects', reply(code))).toThrow();
  }
  expect(() => parseSyncReply('read_context', reply('SERVICE_UNAVAILABLE'))).toThrow();
  expect(() =>
    parseSyncReply('read_context', {
      ...reply('NOT_FOUND'),
      isError: false,
    }),
  ).toThrow();
});

test('restricted and source-backed replacements are never rendered', () => {
  expect(
    renderReloryRecord(candidate, project, { ...body, restricted: true }, now),
  ).toBeUndefined();
  expect(
    renderReloryRecord(
      candidate,
      project,
      {
        ...body,
        provenance: 'gitlab_source',
        evidence_status: 'source',
      },
      now,
    ),
  ).toBeUndefined();
});

test('inventory pages bind project, order, continuation and snapshot', async () => {
  const { discoverInventory } = await import('../scripts/obsidian-memory-sync.js');
  const organizationId = randomUUID();
  const ids = [randomUUID(), randomUUID()].sort();
  const snapshot = { revision: '42', epoch: 'a'.repeat(32), at: '2026-12-01T00:00:00.000Z' };
  const first = {
    organization_id: organizationId,
    project_id: project.id,
    records: [{ id: ids[0], project_id: project.id, version: 1 }],
    snapshot,
    has_more: true,
    next_after: ids[0],
  };
  const second = {
    organization_id: organizationId,
    project_id: project.id,
    records: [{ id: ids[1], project_id: project.id, version: 2 }],
    snapshot,
    has_more: false,
  };
  const calls: Record<string, unknown>[] = [];
  const result = await discoverInventory(
    [project],
    async (args) => {
      calls.push(args);
      return calls.length === 1 ? first : second;
    },
    organizationId,
  );
  expect(result.records).toHaveLength(2);
  expect(result.snapshots.get(project.id)).toEqual(snapshot);
  expect(calls[1]).toEqual({ project: project.id, after: ids[0], snapshot });
  for (const bad of [
    { ...second, organization_id: randomUUID() },
    { ...second, project_id: randomUUID() },
    { ...second, snapshot: { ...snapshot, revision: '43' } },
    { ...second, records: first.records },
    { ...second, records: [{ id: ids[1], project_id: randomUUID(), version: 1 }] },
    { ...second, has_more: true, next_after: ids[0] },
  ]) {
    let count = 0;
    await expect(
      discoverInventory([project], async () => (++count === 1 ? first : bad), organizationId),
    ).rejects.toThrow();
  }
  let count = 0;
  await expect(
    discoverInventory(
      [project],
      async () => {
        if (++count === 1) return first;
        throw Error('unavailable');
      },
      organizationId,
    ),
  ).rejects.toThrow();
});

test('only current same-project evidence creates links and personal edits stay private', async () => {
  const f = await fixture();
  try {
    const peer = { ...candidate, id: randomUUID(), version: 7 };
    const otherProject = { id: randomUUID(), name: 'Other scope' };
    const outside = { ...candidate, id: randomUUID(), project_id: otherProject.id };
    const all = [candidate, peer, outside];
    const destinations = [project, otherProject];
    const source = (record: { id: string; project_id: string; version: number }) =>
      Promise.resolve({
        ...body,
        id: record.id,
        version: record.version,
        provider_project_id: record.project_id,
        title: record.id === peer.id ? 'Related contract' : 'Current decision',
        content:
          'Changes to WidgetPanel in src/panels/WidgetPanel.tsx under TEST-149.\n<!-- Relory suggested links -->\n![[do-not-embed]]',
      });
    const result = await projectCache(f.vault, f.state, destinations, all, source, now);
    expect(result.links).toBe(2);
    const first = await readFile(f.imported, 'utf8');
    expect(first).toContain(`[[relory/${project.id}/${peer.id}|Related contract]]`);
    expect(first).toContain('v7');
    expect(first).not.toContain(outside.id);
    expect(first).toContain('![[do-not-embed]]\n```');
    expect(first.split('## Related memories')).toHaveLength(2);
    await writeFile(f.edit, 'Private local correction', { mode: 0o600 });
    const index = join(f.vault, 'relory', 'Relory memories.md');
    const noReads = async () => {
      throw Error('unexpected read');
    };
    await projectCache(f.vault, f.state, destinations, all, noReads, now + 1000);
    expect(await readFile(f.imported, 'utf8')).toBe(first);
    const overview = await readFile(index, 'utf8');
    expect(overview).toContain('## My edits on this Mac');
    expect(overview).not.toContain('Private local correction');
    expect(await readFile(f.state, 'utf8')).not.toContain('Private local correction');
    expect(
      (
        await projectCache(
          f.vault,
          f.state,
          destinations,
          [candidate, outside],
          noReads,
          now + 2000,
        )
      ).links,
    ).toBe(0);
    expect(await readFile(f.imported, 'utf8')).not.toContain(peer.id);
    expect(await readFile(index, 'utf8')).not.toContain(peer.id);
    await projectCache(f.vault, f.state, [], [], noReads, now + 3000);
    expect(await readFile(index, 'utf8')).not.toContain(candidate.id);
    expect(await readFile(f.edit, 'utf8')).toBe('Private local correction');
  } finally {
    await f.done();
  }
});

test('removing a generated cache file refreshes it by exact ID without touching local notes', async () => {
  const f = await fixture();
  try {
    await projectCache(f.vault, f.state, [project], [candidate], async () => body, now);
    await rm(f.imported);
    await writeFile(f.edit, 'My personal context', { mode: 0o600 });
    let reads = 0;
    await projectCache(
      f.vault,
      f.state,
      [project],
      [candidate],
      async (item) => {
        expect(item.id).toBe(candidate.id);
        reads++;
        return body;
      },
      now + 1000,
    );
    expect(reads).toBe(1);
    expect(await readFile(f.imported, 'utf8')).toContain(body.content);
    expect(await readFile(f.edit, 'utf8')).toBe('My personal context');
  } finally {
    await f.done();
  }
});

const retained = { ...body, expires_at: '9999-12-31T00:00:00Z' };

test('retained notes show no scheduled expiry while real validity still governs access', () => {
  for (const expires_at of [retained.expires_at, '9999-12-31T00:00:00.000+00:00']) {
    const note = renderReloryRecord(candidate, project, { ...retained, expires_at }, now);
    expect(note?.markdown).toContain('No scheduled expiry');
    expect(note?.markdown).not.toContain('9999');
    expect(note?.expires).toBe(Date.parse(retained.expires_at));
  }
  const valid_until = new Date(now + 60_000).toISOString();
  const limited = { ...retained, valid_until };
  const note = renderReloryRecord(candidate, project, limited, now);
  expect(note?.markdown).toContain('Expires ' + valid_until);
  expect(note?.expires).toBe(now + 60_000);
  expect(renderReloryRecord(candidate, project, limited, now + 60_000)).toBeUndefined();
  expect(renderReloryRecord(candidate, project, body, now)?.markdown).toContain(
    'Expires ' + body.expires_at,
  );
  expect(
    renderReloryRecord(candidate, project, { ...retained, state: 'revoked' }, now),
  ).toBeUndefined();
});

test.each([true, false])(
  'old notes revalidate once without a version bump, inventory available %s',
  async (available) => {
    const f = await fixture();
    try {
      await projectCache(f.vault, f.state, [project], [candidate], async () => body, now);
      await writeFile(f.edit, 'Local correction', { mode: 0o600 });
      // Receipts written before retention changed have no projection format.
      await writeFile(
        f.state,
        JSON.stringify([
          { ...candidate, title: body.title, checked: now, expires: Date.parse(body.expires_at) },
        ]),
      );
      const inventory = available ? [candidate] : undefined;
      let reads = 0;
      const read = async () => {
        reads++;
        return retained;
      };
      const updated = await projectCache(f.vault, f.state, [project], inventory, read, now + 1);
      expect(updated).toMatchObject({ imported: 1, remaining: 0, interrupted: false });
      expect(await readFile(f.imported, 'utf8')).toContain('No scheduled expiry');
      await projectCache(f.vault, f.state, [project], inventory, read, now + 2);
      expect(reads).toBe(1);
      await projectCache(f.vault, f.state, [project], [], read, now + 3);
      expect(reads).toBe(1);
      await expect(readFile(f.imported)).rejects.toHaveProperty('code', 'ENOENT');
      expect(await readFile(f.edit, 'utf8')).toBe('Local correction');
    } finally {
      await f.done();
    }
  },
);

test('old deadlines are not extended offline and expired notes can be authorized again by exact ID', async () => {
  const f = await fixture();
  try {
    const deadline = now + 1000;
    const old = { ...body, expires_at: new Date(deadline).toISOString() };
    await projectCache(f.vault, f.state, [project], [candidate], async () => old, now);
    await writeFile(
      f.state,
      JSON.stringify([{ ...candidate, title: body.title, checked: now, expires: deadline }]),
    );
    const failed = await projectCache(
      f.vault,
      f.state,
      [project],
      undefined,
      async () => {
        throw Error('offline');
      },
      now + 1,
    );
    expect(failed.interrupted).toBe(true);
    expect(await readFile(f.imported, 'utf8')).toContain('Expires ' + old.expires_at);
    const fresh = await projectCache(
      f.vault,
      f.state,
      [project],
      undefined,
      async (item) => {
        expect(item).toEqual(candidate);
        await expect(readFile(f.imported)).rejects.toHaveProperty('code', 'ENOENT');
        return retained;
      },
      deadline,
    );
    expect(fresh.imported).toBe(1);
    const stale = await projectCache(
      f.vault,
      f.state,
      undefined,
      undefined,
      async () => retained,
      deadline + 3_600_000,
    );
    expect(stale.imported).toBe(0);
    await expect(readFile(f.imported)).rejects.toHaveProperty('code', 'ENOENT');
  } finally {
    await f.done();
  }
});

test('vault links use the same file across punctuation and ignore shared folder names', async () => {
  const f = await fixture();
  try {
    const peer = { ...candidate, id: randomUUID() };
    const unrelated = { ...candidate, id: randomUUID() };
    const files = new Map<string, string>([
      [candidate.id, 'Check apps/shared-workspace/dataService/client.ts.'],
      [peer.id, 'Read `apps/shared-workspace/dataService/client.ts` next.'],
      [unrelated.id, 'Compare apps/shared-workspace/dataService/other.ts.'],
    ]);
    const outcome = await projectCache(
      f.vault,
      f.state,
      [project],
      [candidate, peer, unrelated],
      async (item) => ({ ...body, id: item.id, content: files.get(item.id) }),
      now,
    );
    expect(outcome.links).toBe(2);
    const note = await readFile(f.imported, 'utf8');
    expect(note).toContain(peer.id);
    expect(note).not.toContain(unrelated.id);
    expect(note).toContain('shared path `apps/shared-workspace/dataservice/client.ts`');
    expect(note).not.toContain('symbol `shared-workspace`');
  } finally {
    await f.done();
  }
});
