import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AppError, uuid } from '../packages/domain/src/index.js';
import { assertSafe } from '../packages/security/src/index.js';

type VersionRow = Readonly<{
  record_id: string;
  version: number;
  title: string;
  content: string;
  paths: string[];
  declared_repository_ref?: string | null;
  declared_branch?: string | null;
  declared_commit_sha?: string | null;
  declared_migration_id?: string | null;
}>;

export type ContextSecretFinding = Readonly<{ record_id: string; version: number }>;
export type ContextSecretAuditResult = Readonly<{
  project_id: string;
  scanned_versions: number;
  findings: readonly ContextSecretFinding[];
  complete: boolean;
  next_cursor?: Readonly<{ record_id: string; version: number }>;
}>;
export type ContextSecretAuditAllProjectsResult = Readonly<{
  scanned_projects: number;
  scanned_versions: number;
  findings: readonly (ContextSecretFinding & { project_id: string })[];
  complete: boolean;
  incomplete_projects: readonly Readonly<{
    project_id: string;
    scanned_versions: number;
    next_cursor?: Readonly<{ record_id: string; version: number }>;
  }>[];
}>;

export interface ContextSecretAuditClient {
  query(sql: string, parameters: unknown[]): Promise<{ rows: unknown[] }>;
}

const PAGE_SIZE = 100;
const MAX_VERSIONS_PER_RUN = 10_000;
const versionQuery = `
  SELECT record_id,version,title,content,paths,declared_repository_ref,declared_branch,declared_commit_sha,declared_migration_id
  FROM app.record_versions
  WHERE project_id=$1
    AND ($2::uuid IS NULL OR (record_id,version)>($2::uuid,$3::integer))
  ORDER BY record_id,version
  LIMIT $4
`;
const projectQuery = 'SELECT id FROM app.projects ORDER BY id';

function isVersionRow(value: unknown): value is VersionRow {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Partial<VersionRow>;
  return (
    uuid.safeParse(row.record_id).success &&
    Number.isInteger(row.version) &&
    row.version! >= 1 &&
    typeof row.title === 'string' &&
    typeof row.content === 'string' &&
    Array.isArray(row.paths) &&
    row.paths.every((path) => typeof path === 'string')
  );
}

export async function auditAllProjectContextSecrets(
  client: ContextSecretAuditClient,
  options: { maxVersionsPerProject?: number } = {},
): Promise<ContextSecretAuditAllProjectsResult> {
  const maxVersionsPerProject = options.maxVersionsPerProject ?? MAX_VERSIONS_PER_RUN;
  if (
    !Number.isInteger(maxVersionsPerProject) ||
    maxVersionsPerProject < 1 ||
    maxVersionsPerProject > MAX_VERSIONS_PER_RUN
  )
    throw new Error('Invalid context scan options');

  const inventory = await client.query(projectQuery, []);
  if (!Array.isArray(inventory.rows)) throw new Error('Invalid project scan inventory');
  const projectIds = inventory.rows.map((row) => {
    if (typeof row !== 'object' || row === null || !('id' in row))
      throw new Error('Invalid project scan inventory');
    const parsed = uuid.safeParse(row.id);
    if (!parsed.success) throw new Error('Invalid project scan inventory');
    return parsed.data;
  });
  if (new Set(projectIds).size !== projectIds.length)
    throw new Error('Invalid project scan inventory');

  const findings: (ContextSecretFinding & { project_id: string })[] = [];
  const incompleteProjects: {
    project_id: string;
    scanned_versions: number;
    next_cursor?: Readonly<{ record_id: string; version: number }>;
  }[] = [];
  let scannedVersions = 0;
  for (const projectId of projectIds) {
    const result = await auditProjectContextSecrets(client, {
      projectId,
      maxVersions: maxVersionsPerProject,
    });
    scannedVersions += result.scanned_versions;
    findings.push(...result.findings.map((finding) => ({ ...finding, project_id: projectId })));
    if (!result.complete)
      incompleteProjects.push({
        project_id: projectId,
        scanned_versions: result.scanned_versions,
        ...(result.next_cursor ? { next_cursor: result.next_cursor } : {}),
      });
  }

  return {
    scanned_projects: projectIds.length,
    scanned_versions: scannedVersions,
    findings,
    complete: incompleteProjects.length === 0,
    incomplete_projects: incompleteProjects,
  };
}

export async function auditProjectContextSecrets(
  client: ContextSecretAuditClient,
  options: {
    projectId: string;
    maxVersions?: number;
    afterRecord?: string;
    afterVersion?: number;
  },
): Promise<ContextSecretAuditResult> {
  const project = uuid.safeParse(options.projectId);
  const cursorRecord = options.afterRecord ? uuid.safeParse(options.afterRecord) : undefined;
  const maxVersions = options.maxVersions ?? MAX_VERSIONS_PER_RUN;
  if (
    !project.success ||
    !Number.isInteger(maxVersions) ||
    maxVersions < 1 ||
    maxVersions > MAX_VERSIONS_PER_RUN ||
    Boolean(options.afterRecord) !== (options.afterVersion !== undefined) ||
    (options.afterRecord && !cursorRecord?.success) ||
    (options.afterVersion !== undefined &&
      (!Number.isInteger(options.afterVersion) || options.afterVersion < 1))
  )
    throw new Error('Invalid context scan options');

  const findings: ContextSecretFinding[] = [];
  let scanned = 0;
  let afterRecord = cursorRecord?.success ? cursorRecord.data : undefined;
  let afterVersion = options.afterVersion;
  let nextCursor: ContextSecretResultCursor | undefined;
  let complete = false;

  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', []);
  try {
    while (scanned < maxVersions) {
      const pageSize = Math.min(PAGE_SIZE, maxVersions - scanned);
      const result = await client.query(versionQuery, [
        project.data,
        afterRecord ?? null,
        afterVersion ?? null,
        pageSize + 1,
      ]);
      if (!Array.isArray(result.rows) || result.rows.length > pageSize + 1)
        throw new Error('Invalid context scan page');

      const page = result.rows.slice(0, pageSize);
      for (const value of page) {
        if (!isVersionRow(value)) throw new Error('Invalid context scan row');
        const row = value;
        try {
          await assertSafe({
            title: row.title,
            content: row.content,
            paths: row.paths,
            declared_repository_ref: row.declared_repository_ref,
            declared_branch: row.declared_branch,
            declared_commit_sha: row.declared_commit_sha,
            declared_migration_id: row.declared_migration_id,
          });
        } catch (error) {
          if (
            error instanceof AppError &&
            ['SENSITIVE_CONTENT_DETECTED', 'UNTRUSTED_INSTRUCTIONS_DETECTED'].includes(error.code)
          ) {
            findings.push({ record_id: row.record_id, version: row.version });
          } else {
            throw new Error('Context scanner unavailable or failed', { cause: error });
          }
        }
        scanned++;
        afterRecord = row.record_id;
        afterVersion = row.version;
      }

      if (result.rows.length < pageSize) {
        complete = true;
        break;
      }
      if (scanned === maxVersions) {
        complete = result.rows.length <= pageSize;
        if (!complete && afterRecord && afterVersion)
          nextCursor = { record_id: afterRecord, version: afterVersion };
        break;
      }
    }
    await client.query('COMMIT', []);
  } catch (error) {
    await client.query('ROLLBACK', []).catch(() => {});
    throw new Error('Context scan failed; no content was printed or changed', { cause: error });
  }

  return {
    project_id: project.data,
    scanned_versions: scanned,
    findings,
    complete,
    ...(nextCursor ? { next_cursor: nextCursor } : {}),
  };
}

type ContextSecretResultCursor = NonNullable<ContextSecretAuditResult['next_cursor']>;

function parseArgs(argv: string[]): {
  allProjects: boolean;
  projectId?: string;
  maxVersions: number;
  afterRecord?: string;
  afterVersion?: number;
} {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith('--') || !value || value.startsWith('--') || key in values)
      throw new Error('Expected unique --name value arguments');
    values[key.slice(2)] = value;
  }
  if (
    Object.keys(values).some(
      (key) =>
        !['project', 'all-projects', 'max-versions', 'after-record', 'after-version'].includes(key),
    )
  )
    throw new Error('Unknown context scan argument');
  const projectId = values.project;
  const allProjects = values['all-projects'] === 'true';
  if (
    (values['all-projects'] !== undefined && !allProjects) ||
    (allProjects &&
      (projectId !== undefined || values['after-record'] || values['after-version'])) ||
    (!allProjects && !projectId)
  )
    throw new Error('Choose exactly one of --project PROJECT_UUID or --all-projects true');
  const maxVersions = Number(values['max-versions'] ?? MAX_VERSIONS_PER_RUN);
  const afterVersion =
    values['after-version'] === undefined ? undefined : Number(values['after-version']);
  return {
    allProjects,
    ...(projectId ? { projectId } : {}),
    maxVersions,
    ...(values['after-record'] ? { afterRecord: values['after-record'] } : {}),
    ...(afterVersion === undefined ? {} : { afterVersion }),
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const { operatorPool } = await import('./operator-database.js');
  const pool = await operatorPool();
  try {
    const client = await pool.connect();
    let result: ContextSecretAuditResult | ContextSecretAuditAllProjectsResult;
    try {
      result = options.allProjects
        ? await auditAllProjectContextSecrets(client, {
            maxVersionsPerProject: options.maxVersions,
          })
        : await auditProjectContextSecrets(client, {
            projectId: options.projectId!,
            maxVersions: options.maxVersions,
            ...(options.afterRecord ? { afterRecord: options.afterRecord } : {}),
            ...(options.afterVersion === undefined ? {} : { afterVersion: options.afterVersion }),
          });
    } finally {
      client.release();
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.complete || result.findings.length > 0) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    process.stderr.write('Context secret audit failed; no content was printed or changed.\n');
    process.exitCode = 1;
  });
}
