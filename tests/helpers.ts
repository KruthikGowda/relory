import { PGlite } from '@electric-sql/pglite';
import { readdir, readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import {
  bindPrincipal,
  connectDatabase,
  type Database,
  type Sql,
} from '../packages/storage/src/index.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import pg from 'pg';

async function backend(): Promise<{ db: Database; owner: Sql }> {
  if (process.env.TEST_POSTGRES_URL) {
    const admin = new pg.Client({ connectionString: process.env.TEST_POSTGRES_URL });
    await admin.connect();
    const name = `ctx_test_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = new URL(process.env.TEST_POSTGRES_URL);
    url.pathname = `/${name}`;
    const ownerPool = new pg.Pool({ connectionString: url.toString() });
    // The disposable PostgreSQL container may be stopped immediately after a child benchmark exits.
    // Active query failures still reject; ignore only errors emitted by idle pooled connections.
    ownerPool.on('error', () => undefined);
    await ownerPool.query(
      'CREATE TABLE public.schema_migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())',
    );
    for (const file of (await readdir(new URL('../migrations/', import.meta.url)))
      .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
      .sort()) {
      const migration = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await ownerPool.query(migration);
      await ownerPool.query('INSERT INTO public.schema_migrations(name,checksum) VALUES($1,$2)', [
        file.slice(0, -4),
        createHash('sha256').update(migration).digest('hex'),
      ]);
    }
    const appUrl = new URL(url);
    appUrl.username = 'context_app';
    appUrl.password = process.env.TEST_APP_PASSWORD!;
    const runtime = await connectDatabase(appUrl.toString(), false);
    return {
      owner: { query: async (text, params) => ownerPool.query(text, params) },
      db: {
        ...runtime,
        close: async () => {
          await runtime.close();
          await ownerPool.end();
          await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
          await admin.end();
        },
      },
    };
  }
  const engine = new PGlite();
  await engine.exec('CREATE ROLE context_app');
  await engine.exec(
    'CREATE TABLE public.schema_migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())',
  );
  for (const file of (await readdir(new URL('../migrations/', import.meta.url)))
    .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
    .sort()) {
    const migration = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    await engine.exec(migration);
    await engine.query('INSERT INTO public.schema_migrations(name,checksum) VALUES($1,$2)', [
      file.slice(0, -4),
      createHash('sha256').update(migration).digest('hex'),
    ]);
  }
  let pending: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = pending.then(fn, fn);
    pending = next.catch(() => {});
    return next;
  };
  const sql: Sql = {
    query: async (text: string, params: unknown[] = []) =>
      engine.query<Record<string, unknown>>(text, params),
  };
  const db: Database = {
    query: async (text, params) =>
      serialize(async () => {
        await engine.exec('BEGIN; SET LOCAL ROLE context_app');
        try {
          const result = await sql.query(text, params);
          await engine.exec('COMMIT');
          return result;
        } catch (e) {
          await engine.exec('ROLLBACK');
          throw e;
        }
      }),
    transaction: async (p, fn) =>
      serialize(async () => {
        await engine.exec('BEGIN; SET LOCAL ROLE context_app');
        try {
          await bindPrincipal(sql, p);
          const result = await fn(sql);
          await engine.exec('COMMIT');
          return result;
        } catch (e) {
          await engine.exec('ROLLBACK');
          throw e;
        }
      }),
    close: async () => engine.close(),
  };
  const owner: Sql = { query: async (text, params) => serialize(() => sql.query(text, params)) };
  return { db, owner };
}

export async function fixture() {
  const { db, owner } = await backend();
  const org = randomUUID(),
    otherOrg = randomUUID(),
    project = randomUUID(),
    consumer = randomUUID(),
    unrelated = randomUUID(),
    foreign = randomUUID(),
    subject = randomUUID(),
    otherSubject = randomUUID();
  await owner.query('INSERT INTO app.organizations VALUES($1,$2),($3,$4)', [
    org,
    'Example org',
    otherOrg,
    'Other org',
  ]);
  for (const [id, organization, name] of [
    [project, org, 'Provider'],
    [consumer, org, 'Consumer'],
    [unrelated, org, 'Unrelated'],
    [foreign, otherOrg, 'Foreign'],
  ])
    await owner.query(
      'INSERT INTO app.projects(id,organization_id,name,share_contracts) VALUES($1,$2,$3,true)',
      [id, organization, name],
    );
  await owner.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2),($3,$4)', [
    subject,
    org,
    otherSubject,
    otherOrg,
  ]);
  for (const id of [project, consumer, unrelated])
    await owner.query('INSERT INTO app.memberships VALUES($1,$2,$3,$4)', [
      org,
      id,
      subject,
      'maintainer',
    ]);
  await owner.query('INSERT INTO app.memberships VALUES($1,$2,$3,$4)', [
    otherOrg,
    foreign,
    otherSubject,
    'maintainer',
  ]);
  await owner.query('INSERT INTO app.dependencies VALUES($1,$2,$3)', [org, consumer, project]);
  async function session(
    projectId = project,
    requestedScopes = ['context:read', 'context:publish', 'work:write'],
    sourcePublisher = false,
  ) {
    const token = newToken(),
      id = randomUUID();
    await owner.query(
      `INSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at,source_publisher)
      VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '1 hour',$7)`,
      [
        id,
        projectId === foreign ? otherOrg : org,
        projectId,
        projectId === foreign ? otherSubject : subject,
        tokenDigest(token),
        requestedScopes,
        sourcePublisher,
      ],
    );
    return { token, id, projectId };
  }
  return {
    db,
    owner,
    org,
    otherOrg,
    project,
    consumer,
    unrelated,
    foreign,
    subject,
    otherSubject,
    session,
  };
}
