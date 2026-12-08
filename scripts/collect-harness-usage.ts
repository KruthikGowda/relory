import { writeFile, rename, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { harnessRunSchema, observationsSchema, extractHarnessUsage } from './harness-usage.js';
import {
  readPrivateFile,
  assertPrivateDirectory,
  assertSafe,
} from '../packages/security/src/index.js';
const registrySchema = z.strictObject({
  organization_id: observationsSchema.shape.organization_id,
  runs: z
    .array(
      harnessRunSchema.omit({ usage: true, finished_at: true, status: true }).extend({
        source: z.string().min(1),
        status: z.enum(['running', 'completed', 'failed', 'awaiting_review']),
        finished_at: harnessRunSchema.shape.finished_at,
      }),
    )
    .max(50),
});
const registry = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw Error('Expected private run registry');
const directory = resolve('.local/admin');
await mkdir(directory, { recursive: true, mode: 0o700 });
await assertPrivateDirectory(directory);
let stopping = false;
for (const event of ['SIGTERM', 'SIGINT'] as const)
  process.once(event, () => {
    stopping = true;
  });
do {
  const temporary = resolve(directory, `${randomUUID()}.tmp`);
  try {
    const config = registrySchema.parse(
      JSON.parse((await readPrivateFile(registry, 65536)).toString('utf8')),
    );
    const runs = [];
    for (const run of config.runs) {
      await assertSafe({ label: run.label });
      let usage = null;
      try {
        const source = await readPrivateFile(resolve(run.source), 33554432);
        usage = extractHarnessUsage(source.toString('utf8').split('\n'), run.harness);
      } catch {
        /* Unavailable counters are not zero usage. */
      }
      const { source: _, ...metadata } = run;
      void _;
      runs.push({ ...metadata, usage });
    }
    const output = observationsSchema.parse({
      organization_id: config.organization_id,
      generated_at: new Date().toISOString(),
      runs,
    });
    await writeFile(temporary, JSON.stringify(output), { mode: 0o600, flag: 'wx' });
    await rename(temporary, resolve(directory, 'observations.json'));
  } catch {
    await rm(temporary, { force: true });
    process.stderr.write('Harness usage collection unavailable; previous counters retained.\n');
  }
  if (!process.argv.includes('--watch') || stopping) break;
  await new Promise<void>((done) => {
    const finish = () => {
      clearTimeout(timer);
      process.removeListener('SIGTERM', finish);
      process.removeListener('SIGINT', finish);
      done();
    };
    const timer = setTimeout(finish, 5000);
    process.once('SIGTERM', finish);
    process.once('SIGINT', finish);
  });
} while (!stopping);
