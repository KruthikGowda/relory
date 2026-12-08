import { mkdir, open, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { uuid } from '../packages/domain/src/index.js';
import {
  assertPrivateDirectory,
  assertSafe,
  readPrivateFile,
} from '../packages/security/src/index.js';
import { collectAdminSnapshot } from './admin-snapshot.js';
import { operatorPool } from './operator-database.js';
import { memorySyncReportSchema } from './project-memory-sync.js';

const organization = uuid.parse(process.argv[2]);
const directory = resolve('.local/admin');
await mkdir(directory, { recursive: true, mode: 0o700 });
await assertPrivateDirectory(directory);
const pool = await operatorPool();
async function memorySync(projects: Set<unknown>) {
  try {
    const report = memorySyncReportSchema.parse(
      JSON.parse(
        (await readPrivateFile(resolve(directory, 'memory-sync.json'), 131072)).toString('utf8'),
      ),
    );
    if (
      report.organization_id !== organization ||
      [...report.entries, ...report.discovery].some((entry) => !projects.has(entry.project_id))
    )
      return undefined;
    await assertSafe(report.entries.map((entry) => entry.title));
    return { checked_at: report.checked_at, entries: report.entries, discovery: report.discovery };
  } catch {
    return undefined;
  }
}
let stopping = false;
process.once('SIGINT', () => {
  stopping = true;
});
process.once('SIGTERM', () => {
  stopping = true;
});
try {
  do {
    const client = await pool.connect();
    const temporary = `${directory}/${randomUUID()}.tmp`;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout='3s'");
      const snapshot = await collectAdminSnapshot(client, organization);
      await client.query('COMMIT');
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(
          JSON.stringify({
            ...snapshot,
            memory_sync: await memorySync(new Set(snapshot.projects.map((project) => project.id))),
          }),
        );
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, `${directory}/snapshot.json`);
      process.stdout.write('Admin metadata snapshot refreshed.\n');
    } catch {
      await client.query('ROLLBACK').catch(() => {});
      process.stderr.write('Admin snapshot refresh failed; previous snapshot retained.\n');
      if (!process.argv.includes('--watch')) process.exitCode = 1;
    } finally {
      await rm(temporary, { force: true });
      client.release();
    }
    if (!process.argv.includes('--watch') || stopping) break;
    await new Promise<void>((done) => {
      const finish = () => {
        clearTimeout(timer);
        process.removeListener('SIGINT', finish);
        process.removeListener('SIGTERM', finish);
        done();
      };
      const timer = setTimeout(finish, 10000);
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
    });
  } while (!stopping);
} finally {
  await pool.end();
}
