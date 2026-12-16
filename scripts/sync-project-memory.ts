import { publisherConnection } from './renew-managed-connection.js';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { uuid } from '../packages/domain/src/index.js';
import {
  assertPrivateDirectory,
  assertSafe,
  readPrivateFile,
} from '../packages/security/src/index.js';
import {
  checkMemoryReviews,
  discoverMemorySources,
  matchesRetainedObservation,
  memoryApproval,
  memoryDiscoverySchema,
  memoryReviewSchema,
  memorySyncEntrySchema,
  memorySyncReceiptSchema,
  memorySyncReportSchema,
  prepareMemorySync,
  readMemorySource,
  sameMemoryPayload,
  type MemorySyncRow,
} from './project-memory-sync.js';

const directory = resolve('.local/memory-sync');
const reportDirectory = resolve('.local/admin');
const readJson = async (file: string) =>
  JSON.parse((await readPrivateFile(file, 512000)).toString('utf8'));
const configSchema = z.strictObject({
  organization_id: uuid,
  credential_file: z.string().min(1).max(2048),
  endpoint: z.url(),
  entries: z.array(memorySyncEntrySchema).min(1).max(100),
  discovery: z.array(memoryDiscoverySchema).max(20).default([]),
  reviews: z.array(memoryReviewSchema).max(300).default([]),
});
const resultSchema = z.object({ status: z.literal('ok') });
const publishedRecord = z.object({ id: uuid, version: z.number().int().positive() });
const loadedRecord = publishedRecord.extend({
  provider_project_id: uuid,
  kind: z.literal('observation'),
  paths: z.array(z.string()).max(20),
  provenance: z.literal('agent_proposal'),
  title: z.string(),
  content: z.string(),
  expires_at: z.iso.datetime({ offset: true }),
});
const release = async (target: string, data: unknown) => {
  const tmp = target + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(tmp, target);
  } finally {
    await rm(tmp, { force: true });
  }
};

async function run() {
  await assertPrivateDirectory(directory);
  const config = configSchema.parse(await readJson(join(directory, 'config.json')));
  if (new Set(config.entries.map((entry) => entry.id)).size !== config.entries.length)
    throw Error();
  if (process.argv[2] === '--fingerprints') {
    for (const entry of config.entries)
      process.stdout.write(
        JSON.stringify({
          id: entry.id,
          approval_sha256: memoryApproval(entry, await readMemorySource(entry)),
        }) + '\n',
      );
    return;
  }
  const endpoint = new URL(config.endpoint);
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.pathname !== '/mcp' ||
    (endpoint.protocol !== 'https:' &&
      !(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1'))
  )
    throw Error();
  await assertPrivateDirectory(reportDirectory);
  const snapshot = z
    .object({ organization_id: uuid })
    .parse(await readJson(join(reportDirectory, 'snapshot.json')));
  if (snapshot.organization_id !== config.organization_id) throw Error();

  const receipts = join(directory, 'receipts');
  await mkdir(receipts, { mode: 0o700, recursive: true });
  await assertPrivateDirectory(receipts);
  const client = new Client({ name: 'relory-project-memory-sync', version: '1.0.0' });
  const rows: MemorySyncRow[] = [];
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 6000 });
    const part = Array.isArray(result.content) ? result.content[0] : undefined;
    if (result.isError || part?.type !== 'text') throw Error();
    const payload: unknown = JSON.parse(part.text);
    resultSchema.parse(payload);
    return payload;
  };
  let projects = new Set<string>();
  try {
    const credential = z
      .union([
        z.strictObject({ storage: z.literal('publisher-keychain'), mcp_url: z.url() }),
        z.object({
          storage: z.never().optional(),
          token: z.string().regex(/^ctx_[A-Za-z0-9_-]{43}$/),
          mcp_url: z.url(),
        }),
      ])
      .parse(await readJson(resolve(config.credential_file)));
    if (endpoint.href !== new URL(credential.mcp_url).href) throw Error();
    const auth =
      credential.storage === 'publisher-keychain'
        ? await publisherConnection(endpoint, true)
        : credential;
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, {
        requestInit: {
          redirect: 'error',
          headers: { Authorization: 'Bearer ' + auth.token },
        },
      }),
      { timeout: 6000 },
    );
    const available = z
      .object({ projects: z.array(z.object({ id: uuid })) })
      .parse(await call('list_projects', {}));
    projects = new Set(available.projects.map((p) => p.id));
  } catch {
    process.stderr.write('Relory memory sync could not establish an authorized connection.\n');
  }

  try {
    for (const entry of config.entries) {
      await assertSafe({ title: entry.title });
      const row: MemorySyncRow = {
        id: entry.id,
        project_id: entry.project_id,
        harness: entry.harness,
        title: entry.title,
        status: 'failed',
      };
      rows.push(row);
      const target = join(receipts, entry.id + '.json');
      const readRecord = async (id: string) =>
        loadedRecord
          .refine((record) => record.provider_project_id === entry.project_id && record.id === id)
          .parse(await call('read_context', { project: entry.project_id, id }));
      try {
        const previous = await readJson(target)
          .then((data) => memorySyncReceiptSchema.parse(data))
          .catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
            throw Error();
          });
        if (previous?.project_id === entry.project_id) {
          row.record_id = previous.record_id;
          row.version = previous.version;
          row.synced_at = previous.synced_at;
        }
        const source = await readMemorySource(entry).catch(() => undefined);
        if (source === undefined) {
          row.status = 'source_unavailable';
          continue;
        }
        const prepared = await prepareMemorySync(entry, source, previous);
        if (prepared.status !== 'ready') {
          row.status = prepared.status;
          if (row.status === 'unchanged') {
            row.status = 'failed';
            if (!previous || !projects.has(entry.project_id)) continue;
            const read = await readRecord(previous.record_id);
            if (read.id === previous.record_id && read.version === previous.version)
              row.status = 'unchanged';
          }
          continue;
        }
        if (!projects.has(entry.project_id)) continue;
        if (previous) {
          const current = await readRecord(previous.record_id);
          if (matchesRetainedObservation(previous, current, prepared.proposal)) {
            if (previous.approval_sha256 !== prepared.approval) {
              await release(target, { ...previous, approval_sha256: prepared.approval });
            }
            row.status = 'unchanged';
            continue;
          }
          if (
            current.id !== previous.record_id ||
            (current.version !== previous.version &&
              !(
                current.version === previous.version + 1 &&
                sameMemoryPayload(current, prepared.proposal)
              ))
          )
            continue;
        }
        const response = publishedRecord.parse(
          await call('propose_context', { project: entry.project_id, ...prepared.proposal }),
        );
        const read = await readRecord(response.id);
        if (
          read.id !== response.id ||
          read.version !== response.version ||
          !sameMemoryPayload(read, prepared.proposal)
        )
          continue;
        const receipt = {
          project_id: entry.project_id,
          record_id: response.id,
          version: response.version,
          approval_sha256: prepared.approval,
          synced_at: new Date().toISOString(),
        };
        await release(target, receipt);
        row.record_id = receipt.record_id;
        row.version = receipt.version;
        row.synced_at = receipt.synced_at;
        row.status = 'synced';
      } catch {
        // Per-entry failure is metadata only. Preserve its last known receipt.
      }
    }
    const candidates = [];
    const discovery = [];
    for (const group of config.discovery) {
      const found = await discoverMemorySources(group, config.entries).catch(() => undefined);
      const { pending, reviewed } = await checkMemoryReviews(group, found ?? [], config.reviews);
      const { project_id, harness } = group;
      candidates.push({ project_id, harness, candidates: pending });
      discovery.push({
        project_id,
        harness,
        available: found !== undefined,
        unreviewed: pending.length,
        reviewed,
      });
    }
    await release(join(directory, 'candidates.json'), candidates);
    await release(
      join(reportDirectory, 'memory-sync.json'),
      memorySyncReportSchema.parse({
        organization_id: config.organization_id,
        checked_at: new Date().toISOString(),
        entries: rows,
        discovery,
      }),
    );
    const counts = Object.fromEntries(
      [...new Set(rows.map((row) => row.status))].map((status) => [
        status,
        rows.filter((row) => row.status === status).length,
      ]),
    );
    process.stdout.write(JSON.stringify(counts) + '\n');
    if (rows.some((row) => row.status === 'failed')) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

run().catch(() => {
  process.stderr.write(
    'Relory memory sync could not finish. Check the local configuration and authorized connection.\n',
  );
  process.exitCode = 1;
});
