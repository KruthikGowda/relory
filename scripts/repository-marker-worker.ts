import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import {
  registry,
  registrations,
  refreshRepository,
  type Snapshot,
  type Registration,
} from './repository-sync.js';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { readPrivateFile } from '../packages/security/src/private-file.js';
import type { Sql } from '../packages/storage/src/index.js';
import { operatorPool } from './operator-database.js';
import { repositoryMarkers } from './repository-markers.js';

const binding = z.strictObject({
  organization: z.uuid(),
  registered: z.boolean().optional(),
  project: z.uuid(),
  root: z.string().min(1).max(2048).startsWith('/'),
  repository: z.string().min(1).max(500),
  ref: z.string().regex(/^refs\/remotes\/origin\/[a-zA-Z0-9_-]+$/),
  since: z.iso.datetime(),
  rules: z
    .array(
      z.strictObject({
        file: z.string().max(256),
        blob: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
        terms: z
          .array(
            z
              .string()
              .min(2)
              .max(100)
              .regex(/[a-z0-9]/i),
          )
          .min(2)
          .max(6),
      }),
    )
    .max(128)
    .optional(),
});
type Target = z.infer<typeof binding>;
const eligible = `r.organization_id=$1 AND r.project_id=$2 AND r.kind<>'handoff'
 AND r.audience='project' AND NOT r.restricted AND v.created_at >= $3::timestamptz
 AND app.operator_memory_eligible(r,v)
`;
const source = `FROM app.records r JOIN app.projects p ON p.id=r.project_id AND p.organization_id=r.organization_id
 JOIN app.record_versions v ON v.record_id=r.id AND v.version=r.current_version
 AND v.organization_id=r.organization_id AND v.project_id=r.project_id`;

// Fail independently of the capture transaction. Only IDs and versions are
// retained between passes. A restart rechecks the interval idempotently.
export async function enrichRepository(
  sql: Sql,
  target: Target,
  seen = new Set<string>(),
  apply = false,
) {
  const t = binding.parse(target);
  const scope =
    eligible +
    (t.registered
      ? ' AND p.workspace_repository=$4'
      : ' AND (p.workspace_repository IS NULL OR p.workspace_repository=$4)');
  const args = [t.organization, t.project, t.since, t.repository];
  const rows = (
    await sql.query(
      `SELECT r.id,v.version,v.title,v.content ${source} WHERE ${scope}
   AND NOT ((r.id::text||':'||v.version::text)=ANY($5::text[]))
   ORDER BY v.created_at,r.id LIMIT 16`,
      [...args, [...seen]],
    )
  ).rows;
  if (!rows.length) return { checked: 0, matched: 0, inserted: 0 };
  const matched = await repositoryMarkers(
    t,
    rows.map((row) => row.title + '\n' + row.content),
    false,
    t.rules,
  );
  let inserted = 0;
  const completed: string[] = [];
  for (const [n, row] of rows.entries()) {
    const keys = matched[n]!.map((h) =>
      createHash('md5').update(h.file.toLowerCase()).digest('hex'),
    );
    if (apply && keys.length) {
      // Recheck every visibility condition, body and version at the write. Only
      // the same 16-byte equality keys as the existing graph can be inserted.
      const changed = await sql.query(
        `WITH eligible AS MATERIALIZED (
      SELECT r.organization_id,r.project_id,r.id,v.version ${source} WHERE ${scope}
      AND r.id=$5 AND v.version=$6 AND v.title=$7 AND v.content=$8
      FOR UPDATE OF r
    ), additions AS (
      SELECT e.*,candidate.key FROM eligible e CROSS JOIN unnest($9::uuid[]) WITH ORDINALITY candidate(key,n)
      WHERE NOT EXISTS(SELECT FROM app.knowledge_index_edges i
        WHERE i.record_id=e.id AND i.version=e.version AND i.entity_kind='path' AND i.entity_hash=candidate.key)
      ORDER BY candidate.n LIMIT greatest(0,64-(SELECT count(*)::int FROM app.knowledge_index_edges
        WHERE record_id=$5 AND version=$6))
    ) INSERT INTO app.knowledge_index_edges(organization_id,project_id,record_id,version,entity_kind,entity_hash)
      SELECT organization_id,project_id,id,version,'path',key FROM additions ON CONFLICT DO NOTHING RETURNING 1`,
        [...args, row.id, row.version, row.title, row.content, keys],
      );
      inserted += changed.rows.length;
    }
    completed.push(row.id + ':' + row.version);
  }
  if (apply) for (const key of completed) seen.add(key);
  return { checked: rows.length, matched: matched.reduce((sum, h) => sum + h.length, 0), inserted };
}
export const automaticConfig = registry
  .extend({
    legacy: z
      .array(binding.pick({ project: true, repository: true, since: true, rules: true }))
      .max(100)
      .default([]),
  })
  .refine((c) => new Set(c.legacy.map((t) => t.project)).size === c.legacy.length);
type AutomaticConfig = z.infer<typeof automaticConfig>;
type Entry = {
  repository: string;
  snapshot: Snapshot | undefined;
  seen: Set<string>;
  next: number;
  work: Promise<void> | undefined;
  failures: number;
};

// One isolated directory per process. Discard abandoned caches on restart without
// touching checkouts, concurrent previews, or another organization's cache.
async function privateCache(config: string, org: string) {
  const parent = await realpath(dirname(config));
  const prefix = 'repository-cache-' + org + '-';
  for (const name of await readdir(parent)) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(name.slice(prefix.length));
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH')
        await rm(join(parent, name), { recursive: true, force: true });
    }
  }
  return mkdtemp(join(parent, prefix + process.pid + '-'));
}
export class RepositoryMonitor {
  private readonly entries = new Map<string, Entry>();
  private running = 0;
  constructor(
    private readonly sql: Sql,
    private readonly config: AutomaticConfig,
    private readonly folder: string,
    private readonly refresh = refreshRepository,
    private readonly now = Date.now,
  ) {}
  private async sync(item: Registration, entry: Entry) {
    this.running++;
    const previous = entry.snapshot;
    try {
      const snapshot = await this.refresh(this.folder, this.config, item, previous);
      if (this.entries.get(item.project) !== entry) {
        await rm(snapshot.root, { recursive: true, force: true });
        return;
      }
      entry.snapshot = snapshot;
      if (previous?.revision !== snapshot.revision) entry.seen.clear();
      entry.failures = 0;
      entry.next = this.now() + 300000;
    } catch {
      entry.snapshot = undefined;
      entry.failures++;
      entry.next = this.now() + Math.min(300000, 15000 * 2 ** Math.min(5, entry.failures - 1));
    } finally {
      this.running--;
      if (previous && previous.root !== entry.snapshot?.root)
        await rm(previous.root, { recursive: true, force: true }).catch(() => {});
      entry.work = undefined;
    }
  }
  async pass(mode: '--watch' | '--once' | '--preview') {
    const items = await registrations(this.sql, this.config, this.config.legacy);
    const active = new Map(items.map((item) => [item.project, item.repository]));
    for (const [id, entry] of this.entries)
      if (active.get(id) !== entry.repository) {
        this.entries.delete(id);
        if (entry.snapshot && !entry.work)
          await rm(entry.snapshot.root, { recursive: true, force: true });
      }
    const status = {
      discovered: items.length,
      ready: 0,
      refreshing: 0,
      deferred: 0,
      checked: 0,
      matched: 0,
      inserted: 0,
      backlog: false,
    };
    // Start due work in age order so a slow provider cannot starve later projects.
    for (const item of items)
      if (!this.entries.has(item.project))
        this.entries.set(item.project, {
          repository: item.repository,
          snapshot: undefined,
          seen: new Set(),
          next: 0,
          work: undefined,
          failures: 0,
        });
    items.sort((a, b) => this.entries.get(a.project)!.next - this.entries.get(b.project)!.next);
    for (const item of items) {
      const entry = this.entries.get(item.project)!;
      if (!entry.work && this.now() >= entry.next && this.running < 2) {
        entry.work = this.sync(item, entry);
        if (mode !== '--watch') await entry.work;
      }
      if (entry.work || this.now() >= entry.next) {
        status.refreshing++;
        continue;
      }
      if (!entry.snapshot) {
        status.deferred++;
        continue;
      }
      const { root, ref } = entry.snapshot;
      try {
        const legacy = this.config.legacy.find(
          (t) => t.project === item.project && t.repository === item.repository,
        );
        const report = await enrichRepository(
          this.sql,
          {
            ...item,
            organization: this.config.organization,
            root,
            ref,
            registered: !legacy,
            ...(legacy?.rules ? { rules: legacy.rules } : {}),
          },
          entry.seen,
          mode !== '--preview',
        );
        status.ready++;
        status.checked += report.checked;
        status.matched += report.matched;
        status.inserted += report.inserted;
        status.backlog ||= report.checked === 16;
      } catch {
        status.deferred++;
      }
    }
    return status;
  }
  async settle() {
    await Promise.all([...this.entries.values()].map((t) => t.work));
  }
}
async function automatic(
  sql: Sql,
  policy: AutomaticConfig,
  config: string,
  mode: '--watch' | '--once' | '--preview',
) {
  const folder = await privateCache(config, policy.organization);
  const monitor = new RepositoryMonitor(sql, policy, folder);
  try {
    let last = '',
      logged = 0;
    do {
      const status = await monitor.pass(mode);
      const line = JSON.stringify(status);
      if (line !== last || Date.now() - logged >= 300000) {
        process.stdout.write(line + '\n');
        logged = Date.now();
        last = line;
      }
      if (mode !== '--watch') {
        if (status.deferred) throw Error('Some repositories unavailable');
        break;
      }
      await sleep(status.backlog ? 500 : status.refreshing ? 1500 : 15000);
    } while (mode === '--watch');
  } finally {
    await monitor.settle();
    await rm(folder, { recursive: true, force: true });
  }
}

async function main() {
  const [config, mode] = process.argv.slice(2);
  if (!config || !['--preview', '--watch', '--once'].includes(mode ?? ''))
    throw Error('Expected config and mode');
  const data: unknown = JSON.parse((await readPrivateFile(config, 128 * 1024)).toString('utf8'));
  const pool = await operatorPool();
  pool.on('error', () => {});
  if (!Array.isArray(data)) {
    try {
      await automatic(
        pool,
        automaticConfig.parse(data),
        config,
        z.enum(['--watch', '--once', '--preview']).parse(mode),
      );
    } finally {
      await pool.end();
    }
    return;
  }
  const targets = z.array(binding).min(1).max(100).parse(data);
  if (new Set(targets.map((t) => t.project)).size !== targets.length)
    throw Error('Duplicate project');
  const seen = targets.map(() => new Set<string>());
  try {
    let first = true;
    do {
      let pending = false;
      for (const [index, t] of targets.entries()) {
        try {
          const status = await enrichRepository(pool, t, seen[index]!, mode !== '--preview');
          if (first || status.checked || mode !== '--watch')
            process.stdout.write(JSON.stringify({ index, ...status }) + '\n');
          pending ||= status.checked === 16;
        } catch {
          if (mode !== '--watch') throw Error('Project unavailable');
          process.stderr.write('Repository check deferred for binding ' + index + '.\n');
        }
      }
      first = false;
      if (mode !== '--watch') break;
      await sleep(pending ? 500 : 15000);
    } while (mode === '--watch');
  } finally {
    await pool.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(() => {
    process.stderr.write('Repository marker worker unavailable.\n');
    process.exitCode = 1;
  });
