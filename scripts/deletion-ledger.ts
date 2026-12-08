import { constants } from 'node:fs';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { lstat, open, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { operatorPool } from './operator-database.js';

const maxRows = 100_000;
const maxBytes = 32 * 1024 * 1024;
const uuid = z.uuid();
const entrySchema = z.strictObject({
  record_id: uuid,
  organization_id: uuid,
  project_id: uuid,
  reason: z.enum(['source_disabled', 'expired']),
  source_id: uuid.nullable(),
  deleted_at: z.iso.datetime({ offset: true }),
  updated_at: z.iso.datetime({ offset: true }),
});
const snapshotSchema = z.strictObject({
  schema_version: z.literal(1),
  created_at: z.iso.datetime({ offset: true }),
  entries: z.array(entrySchema).max(maxRows),
  signature: z.strictObject({
    algorithm: z.literal('ed25519'),
    value: z.string().min(80).max(100),
  }),
});

async function requirePrivateDirectory(path: string): Promise<void> {
  const directory = await lstat(dirname(path));
  if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o777) !== 0o700)
    throw new Error('Snapshot directory must be a real private directory (mode 0700)');
}

async function readKey(pathArg: string): Promise<Buffer> {
  const path = resolve(pathArg);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stats = await file.stat();
    if (!stats.isFile() || (stats.mode & 0o077) !== 0 || stats.size > 16384)
      throw new Error('Signing key must be a private regular file under 16 KiB');
    const bytes = Buffer.alloc(stats.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stats.size) throw new Error('Could not read complete signing key');
    return bytes;
  } finally {
    await file.close();
  }
}

async function writePrivateFile(pathArg: string, content: string): Promise<void> {
  const path = resolve(pathArg);
  await requirePrivateDirectory(path);
  const file = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (((await file.stat()).mode & 0o777) !== 0o600) throw new Error('Key file must be mode 0600');
    await file.writeFile(content, { encoding: 'utf8' });
    await file.sync();
  } catch (error) {
    await file.close();
    await unlink(path).catch(() => undefined);
    throw error;
  }
  await file.close();
}

async function generateSigningKeys(privateArg: string, publicArg: string): Promise<void> {
  const privatePath = resolve(privateArg);
  const publicPath = resolve(publicArg);
  if (privatePath === publicPath) throw new Error('Signing key paths must differ');
  await requirePrivateDirectory(privatePath);
  await requirePrivateDirectory(publicPath);
  const pair = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  await writePrivateFile(privatePath, pair.privateKey);
  try {
    await writePrivateFile(publicPath, pair.publicKey);
  } catch (error) {
    await unlink(privatePath).catch(() => undefined);
    throw error;
  }
  process.stdout.write(`private_key=${privatePath}\npublic_key=${publicPath}\n`);
}

async function exportLedger(pathArg: string, privateKeyArg: string): Promise<void> {
  const path = resolve(pathArg);
  await requirePrivateDirectory(path);
  const privateKey = createPrivateKey((await readKey(privateKeyArg)).toString('utf8'));
  const pool = await operatorPool();
  try {
    const result = await pool.query(
      `SELECT record_id,organization_id,project_id,reason,source_id,
              deleted_at,updated_at
       FROM app.deletion_ledger ORDER BY project_id,record_id LIMIT $1`,
      [maxRows + 1],
    );
    if (result.rows.length > maxRows) throw new Error('Deletion ledger exceeds export row limit');
    const unsignedSnapshot = {
      schema_version: 1,
      created_at: new Date().toISOString(),
      entries: result.rows.map((row) => ({
        record_id: String(row.record_id),
        organization_id: String(row.organization_id),
        project_id: String(row.project_id),
        reason: row.reason,
        source_id: row.source_id === null ? null : String(row.source_id),
        deleted_at: new Date(row.deleted_at as string | Date).toISOString(),
        updated_at: new Date(row.updated_at as string | Date).toISOString(),
      })),
    };
    const signature = sign(null, Buffer.from(JSON.stringify(unsignedSnapshot)), privateKey);
    const snapshot = {
      ...unsignedSnapshot,
      signature: { algorithm: 'ed25519', value: signature.toString('base64') },
    };
    const serialized = `${JSON.stringify(snapshot)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes)
      throw new Error('Deletion ledger exceeds snapshot byte limit');
    const file = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const mode = (await file.stat()).mode & 0o777;
      if (mode !== 0o600) throw new Error('Snapshot file must be mode 0600');
      await file.writeFile(serialized, { encoding: 'utf8' });
      await file.sync();
    } catch (error) {
      await file.close();
      await unlink(path).catch(() => undefined);
      throw error;
    }
    await file.close();
    process.stdout.write(`ledger_entries=${result.rows.length}\nsnapshot=${path}\n`);
  } finally {
    await pool.end();
  }
}

async function readSnapshot(
  pathArg: string,
  publicKeyArg: string,
): Promise<z.infer<typeof snapshotSchema>> {
  const path = resolve(pathArg);
  await requirePrivateDirectory(path);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stats = await file.stat();
    if (!stats.isFile() || (stats.mode & 0o077) !== 0 || stats.size > maxBytes)
      throw new Error('Snapshot must be a private regular file under 32 MiB');
    const bytes = Buffer.alloc(stats.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stats.size) throw new Error('Could not read complete snapshot');
    const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    const snapshot = snapshotSchema.parse(parsed);
    if (new Set(snapshot.entries.map((entry) => entry.record_id)).size !== snapshot.entries.length)
      throw new Error('Snapshot contains duplicate record IDs');
    const { signature, ...unsignedSnapshot } = snapshot;
    const signatureBytes = Buffer.from(signature.value, 'base64');
    if (
      signatureBytes.length !== 64 ||
      signatureBytes.toString('base64') !== signature.value ||
      !verify(
        null,
        Buffer.from(JSON.stringify(unsignedSnapshot)),
        createPublicKey((await readKey(publicKeyArg)).toString('utf8')),
        signatureBytes,
      )
    )
      throw new Error('Deletion ledger snapshot signature is invalid');
    return snapshot;
  } finally {
    await file.close();
  }
}

async function importLedger(pathArg: string, publicKeyArg: string): Promise<void> {
  const snapshot = await readSnapshot(pathArg, publicKeyArg);
  const pool = await operatorPool();
  const client = await pool.connect();
  let inserted = 0;
  try {
    await client.query('BEGIN');
    for (const entry of snapshot.entries) {
      const result = await client.query(
        `INSERT INTO app.deletion_ledger(
           record_id,organization_id,project_id,reason,source_id,deleted_at,updated_at
         ) VALUES($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT(record_id) DO UPDATE SET
           reason=CASE WHEN app.deletion_ledger.reason='source_disabled'
             THEN app.deletion_ledger.reason ELSE EXCLUDED.reason END,
           source_id=COALESCE(app.deletion_ledger.source_id,EXCLUDED.source_id),
           deleted_at=LEAST(app.deletion_ledger.deleted_at,EXCLUDED.deleted_at),
           updated_at=GREATEST(app.deletion_ledger.updated_at,EXCLUDED.updated_at)
         WHERE app.deletion_ledger.organization_id=EXCLUDED.organization_id
           AND app.deletion_ledger.project_id=EXCLUDED.project_id`,
        [
          entry.record_id,
          entry.organization_id,
          entry.project_id,
          entry.reason,
          entry.source_id,
          entry.deleted_at,
          entry.updated_at,
        ],
      );
      if (result.rowCount !== 1)
        throw new Error('Ledger record conflicts with a different project');
      inserted += 1;
    }
    const entriesByProject = new Map<string, { organizationId: string; count: number }>();
    for (const entry of snapshot.entries) {
      const current = entriesByProject.get(entry.project_id);
      entriesByProject.set(entry.project_id, {
        organizationId: entry.organization_id,
        count: (current?.count ?? 0) + 1,
      });
    }
    for (const [projectId, project] of entriesByProject) {
      await client.query(
        `INSERT INTO app.project_recovery_gates(organization_id,project_id,state)
         VALUES($1,$2,'pending')
         ON CONFLICT(project_id) DO UPDATE SET
           state='pending',imported_at=clock_timestamp(),completed_at=NULL`,
        [project.organizationId, projectId],
      );
      await client.query(
        `INSERT INTO app.operator_events(organization_id,project_id,target_id,operation,details)
         VALUES($1,$2,$2,'deletion.import',$3::jsonb)`,
        [project.organizationId, projectId, JSON.stringify({ ledger_entries: project.count })],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
  process.stdout.write(`ledger_entries_imported=${inserted}\n`);
}

async function verifyLedger(pathArg: string, publicKeyArg: string): Promise<void> {
  const snapshot = await readSnapshot(pathArg, publicKeyArg);
  process.stdout.write(`ledger_entries_verified=${snapshot.entries.length}\n`);
}

async function main(): Promise<void> {
  const [operation, ...args] = process.argv.slice(2);
  if (operation === 'keygen' && args.length === 2) await generateSigningKeys(args[0]!, args[1]!);
  else if (operation === 'export' && args.length === 2) await exportLedger(args[0]!, args[1]!);
  else if (operation === 'verify' && args.length === 2) await verifyLedger(args[0]!, args[1]!);
  else if (operation === 'import' && args.length === 2) await importLedger(args[0]!, args[1]!);
  else
    throw new Error(
      'Usage: npm run deletion-ledger -- keygen PRIVATE_KEY PUBLIC_KEY | export PRIVATE_SNAPSHOT PRIVATE_KEY | verify SNAPSHOT PUBLIC_KEY | import SNAPSHOT PUBLIC_KEY',
    );
}

main().catch(() => {
  process.stderr.write(
    'Deletion ledger operation failed; check private file and operator database.\n',
  );
  process.exitCode = 1;
});
