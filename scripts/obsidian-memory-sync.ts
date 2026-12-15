import { publisherConnection } from './renew-managed-connection.js';
import { loadNativeConnection } from './native-connection.js';
import { refreshVaultLinks, withoutVaultLinks } from './obsidian-graph.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { uuid, inventorySnapshotSchema } from '../packages/domain/src/index.js';
import { assertPrivateDirectory, readPrivateFile } from '../packages/security/src/private-file.js';

const MAX_CACHE_AGE = 60 * 60_000;
const RECHECK_AFTER = 30 * 60_000;
const readBatchSize = 80;
const retainedUntil = Date.parse('9999-12-31T00:00:00Z');
// Retention can change without a content version bump. Revalidate old projections
// once through read_context instead of extending their cached deadlines locally.
const noteFormat = 2;
const managed = '<!-- Relory Obsidian sync -->\n';
const version = z.number().int().positive();
const projectSchema = z.object({ id: uuid, name: z.string() });
const candidateSchema = z.object({ id: uuid, project_id: uuid, version });
const recordSchema = z.object({
  id: uuid,
  provider_project_id: uuid,
  version,
  provenance: z.literal('agent_proposal'),
  restricted: z.literal(false).optional(),
  state: z.enum(['accepted', 'proposed']),
  kind: z.string(),
  title: z.string(),
  content: z.string(),
  evidence_status: z.literal('unverified'),
  expires_at: z.iso.datetime({ offset: true }),
  valid_until: z.iso.datetime({ offset: true }).nullable().optional(),
});
type Project = z.infer<typeof projectSchema>;
type Candidate = z.infer<typeof candidateSchema>;
const checkSchema = z.object({
  id: uuid,
  project_id: uuid,
  version,
  checked: z.number(),
  title: z.string().optional(),
  expires: z.number().optional(),
  note_format: z.number().int().positive().optional(),
});

const hasCode = (error: unknown, code: string | number) =>
  error instanceof Error && 'code' in error && error.code === code;

// MCP reports application denials in a text content block. Only definitive
// denials evict a cached record; transport and service failures remain transient.
export function parseSyncReply(
  name: 'list_projects' | 'read_context' | 'context_inventory',
  result: unknown,
) {
  const envelope = z
    .object({
      isError: z.boolean().optional(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).min(1),
    })
    .parse(result);
  const part = envelope.content[0];
  if (part?.type !== 'text' || part.text === undefined) throw new Error('Invalid Relory reply');
  const answer = z
    .object({ status: z.string(), code: z.string().optional() })
    .passthrough()
    .parse(JSON.parse(part.text));
  if (
    name === 'read_context' &&
    envelope.isError &&
    answer.status === 'error' &&
    ['NOT_FOUND', 'FORBIDDEN', 'CONTEXT_WITHHELD'].includes(answer.code ?? '')
  )
    return undefined;
  if (envelope.isError && answer.status === 'error' && answer.code === 'FORBIDDEN')
    throw Object.assign(new Error('Relory access denied'), { code: 'FORBIDDEN' });
  if (envelope.isError || answer.status !== 'ok') throw new Error('Relory read unavailable');
  return answer;
}

async function privateFolder(path: string) {
  await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if (!hasCode(error, 'EEXIST')) throw error;
  });
  await assertPrivateDirectory(path);
}

const readJson = async (path: string, limit: number): Promise<unknown> =>
  JSON.parse((await readPrivateFile(path, limit)).toString('utf8'));

async function writeAtomic(path: string, content: string) {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

const label = (input: string) =>
  input
    .replace(/[^\p{L}\p{N} .,:;'()_+/@&=-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const noteName = (record: Candidate) => `${record.project_id}/${record.id}`;
const localNote = (record: Candidate) => `relory-edits/${noteName(record)}`;

export function renderReloryRecord(
  record: Candidate,
  project: Project,
  response: unknown,
  now: number,
) {
  const parsed = recordSchema.safeParse(response);
  if (!parsed.success) return undefined;
  const data = parsed.data;
  const retention = Date.parse(data.expires_at);
  const expires = Math.min(retention, data.valid_until ? Date.parse(data.valid_until) : Infinity);
  if (
    data.id !== record.id ||
    project.id !== record.project_id ||
    data.provider_project_id !== project.id ||
    data.version !== record.version ||
    expires <= now ||
    Buffer.byteLength(data.content) > 24_000
  )
    return undefined;
  const title = label(data.title) || 'Relory memory';
  const expiryLabel =
    retention === retainedUntil && expires === retainedUntil
      ? 'No scheduled expiry'
      : `Expires ${new Date(expires).toISOString()}`;
  // Literal presentation prevents imported Obsidian embeds, links, and HTML from executing.
  const fence = '`'.repeat(
    Math.max(2, ...Array.from(data.content.matchAll(/`+/g), (run) => run[0].length)) + 1,
  );
  return {
    title,
    expires,
    markdown: [
      managed.trimEnd(),
      `# ${title}`,
      '',
      `[[${localNote(record)}|Add or edit my notes for this memory]]`,
      '',
      `Relory project ${label(project.name)} · ${label(data.kind)} · ${data.state} · version ${data.version}`,
      `\nRecord \`${record.id}\` · Unverified evidence · ${expiryLabel}`,
      '',
      fence,
      data.content,
      fence,
      '',
    ].join('\n'),
  };
}

async function clearManaged(path: string) {
  try {
    if (!(await readPrivateFile(path, 100_000)).toString('utf8').startsWith(managed)) return;
    await rm(path);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
}

export async function projectCache(
  vault: string,
  statePath: string,
  projects: Project[] | undefined,
  inventory: Candidate[] | undefined,
  read: (candidate: Candidate) => Promise<unknown>,
  now = Date.now(),
) {
  const cache = join(vault, 'relory');
  const edits = join(vault, 'relory-edits');
  await assertPrivateDirectory(vault);
  await privateFolder(cache);
  await privateFolder(edits);

  const prior = await readJson(statePath, 8_000_000)
    .then((data) => z.array(checkSchema).parse(data))
    .catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return [];
      throw error;
    });
  const checks = new Map(prior.map((item) => [noteName(item), item]));
  const onDisk = new Set<string>();
  const candidates = inventory && new Map(inventory.map((item) => [noteName(item), item]));
  const projectMap = new Map(projects?.map((project) => [project.id, project]));
  // Remove only managed cache entries. User notes have a separate directory and are never touched.
  for (const folder of await readdir(cache, { withFileTypes: true })) {
    if (!uuid.safeParse(folder.name).success) continue;
    const path = join(cache, folder.name);
    await assertPrivateDirectory(path);
    for (const file of await readdir(path, { withFileTypes: true })) {
      const id = file.name.slice(0, -3);
      if (!file.name.endsWith('.md') || !uuid.safeParse(id).success || !file.isFile()) continue;
      const key = `${folder.name}/${id}`;
      onDisk.add(key);
      const previous = checks.get(key);
      if (
        !previous?.title ||
        now - previous.checked >= MAX_CACHE_AGE ||
        (previous.expires ?? 0) <= now ||
        (projects && !projectMap.has(folder.name)) ||
        (candidates && candidates.get(key)?.version !== previous.version)
      ) {
        await clearManaged(join(path, file.name));
        checks.delete(key);
      }
    }
  }
  for (const [key, check] of checks) {
    if (
      (check.title && !onDisk.has(key)) ||
      (projects && !projectMap.has(check.project_id)) ||
      (candidates && !candidates.has(key))
    )
      checks.delete(key);
  }
  // An unavailable inventory cannot discover new records. Revalidate known IDs through the
  // authenticated read path when project membership is confirmed.
  const known =
    inventory === undefined && projects !== undefined
      ? // A legacy deadline may have just elapsed. Evict its generated file above,
        // but the previous receipt can still identify it for an authorized re-read.
        prior
          .filter((check) => projectMap.has(check.project_id))
          .map(({ id, project_id, version }) => ({ id, project_id, version }))
      : [];
  const todo = (inventory ?? known).filter((record) => {
    const check = checks.get(noteName(record));
    return (
      !check ||
      check.version !== record.version ||
      (check.title !== undefined && check.note_format !== noteFormat) ||
      now - check.checked >= RECHECK_AFTER
    );
  });
  todo.sort(
    (left, right) =>
      (checks.get(noteName(left))?.checked ?? 0) - (checks.get(noteName(right))?.checked ?? 0),
  );

  let processed = 0;
  let interrupted = false;
  for (const record of todo.slice(0, readBatchSize)) {
    const project = projectMap.get(record.project_id);
    if (!project) throw new Error('Inventory project mismatch');
    const key = noteName(record);
    const destination = join(cache, `${key}.md`);
    let response: unknown;
    try {
      response = await read(record);
    } catch {
      interrupted = true;
      break;
    }
    // A current exact read may return a newer version than our local receipt. Bind
    // the response to the same record and provider project before adopting it.
    const parsed = recordSchema.safeParse(response);
    const currentRecord =
      inventory === undefined &&
      parsed.success &&
      parsed.data.id === record.id &&
      parsed.data.provider_project_id === record.project_id &&
      parsed.data.version >= record.version
        ? { id: record.id, project_id: record.project_id, version: parsed.data.version }
        : record;
    const note = renderReloryRecord(currentRecord, project, response, now);
    if (note) {
      await privateFolder(join(cache, record.project_id));
      await privateFolder(join(edits, record.project_id));
      const current = await readPrivateFile(destination, 100_000)
        .then((bytes) => bytes.toString())
        .catch((error: unknown) => {
          if (hasCode(error, 'ENOENT')) return undefined;
          throw error;
        });
      if (current !== undefined && !current.startsWith(managed))
        throw new Error('Cache destination already in use');
      if (!current || withoutVaultLinks(current) !== note.markdown)
        await writeAtomic(destination, note.markdown);
      checks.set(key, {
        ...currentRecord,
        checked: now,
        title: note.title,
        expires: note.expires,
        note_format: noteFormat,
      });
    } else {
      await clearManaged(destination);
      checks.set(key, { ...currentRecord, checked: now });
    }
    processed++;
  }
  await writeAtomic(statePath, JSON.stringify([...checks.values()]) + '\n');

  const visible = [...checks.values()].filter(
    (entry) =>
      entry.title &&
      now - entry.checked < MAX_CACHE_AGE &&
      (entry.expires ?? 0) > now &&
      (!candidates || candidates.has(noteName(entry))),
  );
  const {
    linked,
    edits: personal,
    links,
    counts,
  } = await refreshVaultLinks(vault, visible, writeAtomic);
  const index = [
    '# Relory memories',
    '',
    'This Mac refreshes the imported memories in the background. Open a memory and follow **Add or edit my notes** to write your local correction or add context. Agents read those edits from this vault.',
    '',
    `Imported memories currently available · ${visible.length}`,
    `Related memories · ${linked} linked · ${personal.size} with personal edits`,
    '',
    'Open a note to see suggested connections in this project. Follow a link to explore another step. A shared identifier suggests a relationship and does not prove a dependency.',
    ...(personal.size
      ? [
          '',
          '## My edits on this Mac',
          '',
          ...visible
            .filter((entry) => personal.has(noteName(entry)))
            .map(
              (entry) =>
                `- [[${localNote(entry)}|${entry.title}]] · [[relory/${noteName(entry)}|Shared version ${entry.version}]]`,
            ),
        ]
      : []),
    `\n${inventory && !interrupted ? 'Last check' : 'Connection or inventory unavailable. Cached records expire after an hour. Checked'} · ${new Date(now).toISOString()}`,
    '',
  ];
  for (const projectId of new Set(visible.map((entry) => entry.project_id))) {
    const project = projectMap.get(projectId);
    index.push(`## ${project ? label(project.name) : projectId}`, '');
    const rows = visible
      .filter((item) => item.project_id === projectId)
      .sort((left, right) => left.title!.localeCompare(right.title!));
    const connected = rows.filter((entry) => counts.get(noteName(entry)));
    index.push(
      `${rows.length} memories · ${connected.length} with suggested links · ${rows.length - connected.length} without a match`,
      '',
    );
    for (const entry of rows) {
      index.push(
        `- [[relory/${noteName(entry)}|${entry.title}]] · [[${localNote(entry)}|My notes]] · ${counts.get(noteName(entry)) || 0} related`,
      );
    }
    index.push('');
  }
  await writeAtomic(join(cache, 'Relory memories.md'), index.join('\n'));
  return { imported: visible.length, links, remaining: todo.length - processed, interrupted };
}

const inventoryPage = z.object({
  organization_id: uuid,
  project_id: uuid,
  records: z.array(candidateSchema).max(100),
  snapshot: inventorySnapshotSchema,
  has_more: z.boolean(),
  next_after: uuid.optional(),
});

// Nothing is authoritative for withdrawal until every project page completes.
export async function discoverInventory(
  projects: Project[],
  call: (args: Record<string, unknown>) => Promise<unknown>,
  organizationId: string,
): Promise<{
  records: Candidate[];
  snapshots: Map<string, z.infer<typeof inventorySnapshotSchema>>;
}> {
  if (
    projects.length > 100 ||
    new Set(projects.map((project) => project.id)).size !== projects.length
  )
    throw new Error('Invalid inventory projects');
  const records: Candidate[] = [];
  const snapshots = new Map<string, z.infer<typeof inventorySnapshotSchema>>();
  let pages = 0;
  for (const project of [...projects].sort((a, b) => a.id.localeCompare(b.id))) {
    let after: string | undefined;
    let snapshot: z.infer<typeof inventorySnapshotSchema> | undefined;
    do {
      if (++pages > 301) throw new Error('Inventory limit exceeded');
      const page = inventoryPage.parse(
        await call({ project: project.id, ...(after ? { after, snapshot } : {}) }),
      );
      if (
        page.organization_id !== organizationId ||
        page.project_id !== project.id ||
        (snapshot && JSON.stringify(snapshot) !== JSON.stringify(page.snapshot)) ||
        (page.has_more && (!page.next_after || !page.records.length)) ||
        (!page.has_more && page.next_after !== undefined)
      )
        throw new Error('Invalid inventory page');
      snapshot = page.snapshot;
      let previous = after;
      for (const record of page.records) {
        if (record.project_id !== project.id || (previous && record.id <= previous))
          throw new Error('Invalid inventory record');
        records.push(record);
        previous = record.id;
      }
      if (records.length > 20_000 || (page.has_more && page.next_after !== previous))
        throw new Error('Invalid inventory continuation');
      after = page.has_more ? page.next_after : undefined;
    } while (after);
    if (!snapshot) throw new Error('Missing inventory snapshot');
    snapshots.set(project.id, snapshot);
  }
  return { records, snapshots };
}

async function fileConnection(workspace: string, endpoint: URL) {
  const config = z
    .object({ credential_file: z.string() })
    .parse(await readJson(join(workspace, '.local/memory-sync/config.json'), 512_000));
  const auth = z
    .union([
      z.strictObject({ storage: z.literal('publisher-keychain'), mcp_url: z.url() }),
      z.object({
        storage: z.never().optional(),
        mcp_url: z.url(),
        token: z.string().regex(/^ctx_[A-Za-z0-9_-]{43}$/),
        expires_at: z.iso.datetime({ offset: true }),
      }),
    ])
    .parse(await readJson(resolve(workspace, config.credential_file), 8192));
  if (endpoint.href !== new URL(auth.mcp_url).href) throw Error('Unexpected Relory connection');
  if (auth.storage === 'publisher-keychain')
    return { ...(await publisherConnection(endpoint, false)), expires_at: undefined };
  return auth;
}

async function run() {
  const native = process.argv[2] === '--native';
  const workspace = native
    ? resolve(process.argv[3] ?? process.cwd())
    : fileURLToPath(new URL('../', import.meta.url));
  const vault = join(homedir(), '.local', 'share', 'work-context');
  const state = join(workspace, '.local/obsidian-sync');
  await privateFolder(state);
  const statePath = join(state, 'checks.json');
  const client = new Client({ name: 'relory-obsidian-sync', version: '1.0.0' });
  const call = async (
    name: 'list_projects' | 'read_context' | 'context_inventory',
    args: Record<string, unknown>,
  ) => {
    let result: unknown;
    try {
      result = await client.callTool({ name, arguments: args }, undefined, { timeout: 7500 });
    } catch (error) {
      if (name === 'read_context' && [401, 403, 404].some((code) => hasCode(error, code)))
        return undefined;
      throw error;
    }
    return parseSyncReply(name, result);
  };
  let projects: Project[] | undefined;
  let inventory: Candidate[] | undefined;
  let snapshots = new Map<string, z.infer<typeof inventorySnapshotSchema>>();
  try {
    const config = z
      .object({ endpoint: z.url(), organization_id: uuid })
      .parse(
        await readJson(
          join(
            workspace,
            native ? '.local/obsidian-sync/connection.json' : '.local/memory-sync/config.json',
          ),
          512_000,
        ),
      );
    const endpoint = new URL(config.endpoint);
    if (
      endpoint.protocol !== 'https:' ||
      endpoint.pathname !== '/mcp' ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      throw new Error('Unexpected Relory connection');
    // The background Mac job resolves its own approved Keychain entry each
    // run, so credential rotation does not require copying a token or restarting.
    const auth = native
      ? { ...(await loadNativeConnection([endpoint.href])), expires_at: undefined }
      : await fileConnection(workspace, endpoint);
    if (auth.expires_at && Date.parse(auth.expires_at) <= Date.now()) {
      projects = [];
      inventory = [];
    } else {
      const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { redirect: 'error', headers: { Authorization: `Bearer ${auth.token}` } },
      });
      await client.connect(transport, { timeout: 7500 });
      const available = await client.listTools(undefined, { timeout: 7500 });
      if (!available.tools.some((tool) => tool.name === 'read_context')) {
        projects = [];
        inventory = [];
      } else {
        const all: Project[] = [];
        let after: string | undefined;
        do {
          const page = z
            .object({
              projects: z.array(projectSchema),
              truncated: z.boolean(),
              next_after: uuid.optional(),
            })
            .parse(await call('list_projects', after ? { after } : {}));
          all.push(...page.projects);
          if (
            all.length > 100 ||
            (page.truncated && (!page.next_after || page.next_after === after))
          )
            throw new Error('Invalid project pagination');
          after = page.truncated ? page.next_after : undefined;
        } while (after);
        projects = all;
        if (available.tools.some((tool) => tool.name === 'context_inventory')) {
          try {
            const discovered = await discoverInventory(
              all,
              (args) => call('context_inventory', args),
              config.organization_id,
            );
            inventory = discovered.records;
            snapshots = discovered.snapshots;
          } catch {
            // Older or changing services can still revalidate known records by exact ID.
          }
        }
      }
    }
  } catch (error) {
    if (hasCode(error, 401) || hasCode(error, 403) || hasCode(error, 'FORBIDDEN')) {
      projects = [];
      inventory = [];
    }
  }
  try {
    const outcome = await projectCache(vault, statePath, projects, inventory, (record) =>
      call('read_context', {
        project: record.project_id,
        id: record.id,
        ...(inventory !== undefined
          ? { inventory_snapshot: snapshots.get(record.project_id) }
          : {}),
      }),
    );
    process.stdout.write(
      `Relory Obsidian sync · ${outcome.imported} available · ${outcome.links} links · ${outcome.remaining} pending checks.\n`,
    );
    if (!inventory || outcome.interrupted) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void run().catch(() => {
    process.stderr.write('Relory Obsidian sync could not complete.\n');
    process.exitCode = 1;
  });
}
