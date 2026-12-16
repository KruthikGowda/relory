import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { readPrivateFile } from '../packages/security/src/private-file.js';
import type { Sql } from '../packages/storage/src/index.js';
import { operatorPool } from './operator-database.js';
import { repositoryMarkers } from './repository-markers.js';

const binding = z.strictObject({
  organization: z.uuid(),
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
const scope = `r.organization_id=$1 AND r.project_id=$2 AND r.kind<>'handoff'
 AND r.audience='project' AND NOT r.restricted AND v.created_at >= $3::timestamptz
 AND app.operator_memory_eligible(r,v)
 AND (p.workspace_repository IS NULL OR p.workspace_repository=$4)`;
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
async function main() {
  const [config, mode] = process.argv.slice(2);
  if (!config || !['--preview', '--watch', '--once'].includes(mode ?? ''))
    throw Error('Expected config and mode');
  const targets = z
    .array(binding)
    .min(1)
    .max(100)
    .parse(JSON.parse((await readPrivateFile(config, 128 * 1024)).toString('utf8')));
  if (new Set(targets.map((t) => t.project)).size !== targets.length)
    throw Error('Duplicate project');
  const pool = await operatorPool();
  pool.on('error', () => {});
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
