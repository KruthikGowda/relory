import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import {
  backupManifestSchema,
  signBackupManifest,
  type UnsignedBackupManifest,
  verifyBackupManifest,
} from './backup-manifest.js';

const root = '.local';
const directory = join(root, 'pilot', 'backups');
const keyDirectory = join(root, 'pilot', 'ledger-keys');
const privateKeyPath = join(keyDirectory, 'deletion-ledger-signing.pem');
const publicKeyPath = join(keyDirectory, 'deletion-ledger-verification.pem');
const uid = process.getuid?.();
if (uid === undefined) throw new Error('Local backup requires a Unix account');
const backupIdPattern = /^context-\d{8}-\d{9}Z-[0-9a-f]{8}$/;

async function ensurePrivateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!(
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'EEXIST'
    ))
      throw error;
  }
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== uid ||
    (info.mode & 0o777) !== 0o700
  )
    throw new Error('Local backup directory is not private');
}

function awaitClose(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}

async function runLedgerCommand(args: string[]): Promise<void> {
  const child = spawn(
    process.execPath,
    ['--env-file-if-exists=.env', '--import', 'tsx', 'scripts/deletion-ledger.ts', ...args],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  );
  const code = await awaitClose(child);
  if (code !== 0) throw new Error('Deletion ledger operation failed');
}

async function ensureSigningKeys(): Promise<void> {
  await ensurePrivateDirectory(keyDirectory);
  let privateInfo;
  let publicInfo;
  try {
    privateInfo = await lstat(privateKeyPath);
  } catch (error) {
    if (!(
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ))
      throw error;
  }
  try {
    publicInfo = await lstat(publicKeyPath);
  } catch (error) {
    if (!(
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    ))
      throw error;
  }
  if (!privateInfo && !publicInfo)
    await runLedgerCommand(['keygen', privateKeyPath, publicKeyPath]);
  else if (!privateInfo || !publicInfo)
    throw new Error('Deletion ledger signing key pair is incomplete');
  for (const path of [privateKeyPath, publicKeyPath]) {
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.uid !== uid ||
      (info.mode & 0o777) !== 0o600
    )
      throw new Error('Deletion ledger key file is not private');
  }
}

async function copyPublicKey(path: string): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(await readFile(publicKeyPath));
    await file.sync();
  } catch (error) {
    await file.close();
    await unlink(path).catch(() => undefined);
    throw error;
  }
  await file.close();
}

async function writeManifest(path: string, content: Record<string, unknown>): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(`${JSON.stringify(content)}\n`, { encoding: 'utf8' });
    await file.sync();
    await file.close();
  } catch (error) {
    await file.close().catch(() => undefined);
    await unlink(path).catch(() => undefined);
    throw error;
  }
}

async function requirePrivateFile(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o777) !== 0o600)
    throw new Error('Backup artifact is not private');
}

async function sha256File(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o777) !== 0o600)
      throw new Error('Backup artifact is not private');
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

async function writeDump(path: string): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  const child = spawn(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'postgres',
      'sh',
      '-ec',
      'exec pg_dump --format=custom --no-owner --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  let timedOut = false;
  const closed = awaitClose(child).then(
    (code) => code,
    () => 1,
  );
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
  }, 120_000);
  try {
    for await (const chunk of child.stdout!) await file.writeFile(chunk);
    const code = await closed;
    if (timedOut || code !== 0) throw new Error('Local backup command failed');
    await file.sync();
  } catch (error) {
    child.kill('SIGTERM');
    await closed;
    throw error;
  } finally {
    clearTimeout(timeout);
    await file.close();
  }
}

async function verifyRestore(
  path: string,
  migrationCount: number,
  latestMigration: string,
): Promise<void> {
  const database = `context_restore_verify_${randomBytes(12).toString('hex')}`;
  const restoreScript = [
    'set -eu',
    'db=$1',
    'expected_count=$2',
    'expected_latest=$3',
    'createdb --username="$POSTGRES_USER" "$db"',
    'cleanup() { dropdb --username="$POSTGRES_USER" --if-exists "$db" >/dev/null 2>&1 || true; }',
    'trap cleanup EXIT',
    'trap "cleanup; exit 1" HUP INT TERM',
    'pg_restore --no-owner --exit-on-error --username="$POSTGRES_USER" --dbname="$db"',
    'actual=$(psql --username="$POSTGRES_USER" --dbname="$db" --tuples-only --no-align --command "SELECT count(*)::text || chr(124) || max(name) FROM public.schema_migrations")',
    'test "$actual" = "$expected_count|$expected_latest"',
  ].join('\n');
  const child = spawn(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'postgres',
      'sh',
      '-ec',
      restoreScript,
      'backup-verify',
      database,
      String(migrationCount),
      latestMigration,
    ],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  );
  const closed = awaitClose(child).then(
    (code) => code,
    () => 1,
  );
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
  }, 120_000);
  try {
    try {
      await pipeline(createReadStream(path), child.stdin!);
    } catch {
      child.kill('SIGTERM');
      await closed;
      throw new Error('Local backup archive stream failed');
    }
    if (timedOut || (await closed) !== 0)
      throw new Error('Local backup restore verification failed');
  } finally {
    clearTimeout(timeout);
  }
}

async function readPrivateArtifact(path: string, maxBytes: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o777) !== 0o600 || info.size > maxBytes)
      throw new Error('Backup artifact is not private');
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) throw new Error('Could not read complete backup artifact');
    return buffer;
  } finally {
    await file.close();
  }
}

async function verifyBackup(manifestArgument: string, trustKeyArgument?: string): Promise<void> {
  const backupDirectory = resolve(directory);
  const manifestPath = resolve(manifestArgument);
  if (dirname(manifestPath) !== backupDirectory)
    throw new Error('Backup manifest must be directly inside the private backup directory');
  for (const path of ['.local', '.local/pilot', directory, keyDirectory])
    await ensurePrivateDirectory(path);
  await requirePrivateFile(manifestPath);
  const manifest = backupManifestSchema.parse(
    JSON.parse((await readPrivateArtifact(manifestPath, 16_384)).toString('utf8')) as unknown,
  );
  const manifestName = basename(manifestPath);
  if (
    manifestName !== `${manifest.backup_id}.manifest.json` ||
    !backupIdPattern.test(manifest.backup_id)
  )
    throw new Error('Backup manifest name does not match its backup ID');
  const expectedFiles = {
    database_dump: `${manifest.backup_id}.dump`,
    deletion_ledger: `${manifest.backup_id}.ledger.json`,
    verification_key: `${manifest.backup_id}.ledger-verification.pem`,
  };
  for (const [key, expected] of Object.entries(expectedFiles))
    if (manifest[key as keyof typeof expectedFiles] !== expected)
      throw new Error('Backup manifest artifact names do not match');
  const dumpPath = join(backupDirectory, expectedFiles.database_dump);
  const ledgerPath = join(backupDirectory, expectedFiles.deletion_ledger);
  const bundledKeyPath = join(backupDirectory, expectedFiles.verification_key);
  for (const path of [dumpPath, ledgerPath, bundledKeyPath]) await requirePrivateFile(path);
  const trustedKeyPath = resolve(trustKeyArgument ?? publicKeyPath);
  await ensurePrivateDirectory(dirname(trustedKeyPath));
  await requirePrivateFile(trustedKeyPath);
  const [dumpHash, ledgerHash, bundledKeyHash, bundledKey, trustedKey] = await Promise.all([
    sha256File(dumpPath),
    sha256File(ledgerPath),
    sha256File(bundledKeyPath),
    readPrivateArtifact(bundledKeyPath, 16_384),
    readPrivateArtifact(trustedKeyPath, 16_384),
  ]);
  if (
    dumpHash !== manifest.sha256.database_dump ||
    ledgerHash !== manifest.sha256.deletion_ledger ||
    bundledKeyHash !== manifest.sha256.verification_key ||
    !bundledKey.equals(trustedKey)
  )
    throw new Error('Backup artifact integrity or key trust check failed');
  if (!verifyBackupManifest(manifest, trustedKey))
    throw new Error('Backup manifest signature verification failed');
  await runLedgerCommand(['verify', ledgerPath, trustedKeyPath]);
  await verifyRestore(dumpPath, manifest.migration_count, manifest.latest_migration);
  process.stdout.write(
    `Verified backup set ${manifest.backup_id}: manifest signature, checksums, trusted ledger signature, and isolated database restore passed.\n`,
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    if (args[0] === 'verify' && (args.length === 2 || args.length === 3)) {
      await verifyBackup(args[1]!, args[2]);
      return;
    }
    throw new Error(
      'Usage: npm run backup:local | npm run backup:verify -- MANIFEST [TRUSTED_PUBLIC_KEY]',
    );
  }
  let phase = 'private_directory_check';
  const stamp = new Date().toISOString().replaceAll(/[-:.]/g, '').replace('T', '-');
  const suffix = randomBytes(4).toString('hex');
  const name = `context-${stamp}-${suffix}`;
  const temporaryDump = join(directory, `.${name}.dump.partial`);
  const temporaryLedger = join(directory, `.${name}.ledger.json.partial`);
  const temporaryPublicKey = join(directory, `.${name}.ledger-verification.pem.partial`);
  const destinationDump = join(directory, `${name}.dump`);
  const destinationLedger = join(directory, `${name}.ledger.json`);
  const destinationPublicKey = join(directory, `${name}.ledger-verification.pem`);
  const destinationManifest = join(directory, `${name}.manifest.json`);
  let publishedDump = false;
  let publishedLedger = false;
  let publishedPublicKey = false;
  let publishedManifest = false;
  try {
    for (const path of ['.local', '.local/pilot', directory, keyDirectory])
      await ensurePrivateDirectory(path);
    phase = 'ledger_signing_key_check';
    await ensureSigningKeys();
    phase = 'migration_inventory';
    const migrationNames = (await readdir('migrations'))
      .filter((migration) => /^\d{3}_[a-z0-9_]+\.sql$/.test(migration))
      .sort();
    if (migrationNames.length === 0) throw new Error('No migration files found');
    // Back up the database that is actually running, including before a pending
    // migration. Counting checkout files incorrectly rejects every pre-upgrade backup.
    const inventory = await promisify(execFile)(
      'docker',
      [
        'compose',
        'exec',
        '-T',
        'postgres',
        'sh',
        '-ec',
        'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --tuples-only --no-align --command "SELECT count(*)::text || chr(124) || max(name) FROM public.schema_migrations"',
      ],
      { encoding: 'utf8', timeout: 10000, maxBuffer: 4096 },
    );
    const applied = /^([1-9]\d{0,3})\|(\d{3}_[a-z0-9_]+)$/.exec(inventory.stdout.trim());
    if (
      !applied ||
      !migrationNames.includes(`${applied[2]}.sql`) ||
      Number(applied[1]) > migrationNames.length
    )
      throw new Error('Invalid applied migration inventory');
    const migrationCount = Number(applied[1]);
    phase = 'database_dump';
    await writeDump(temporaryDump);
    phase = 'isolated_restore_verification';
    const latestMigration = applied[2]!;
    await verifyRestore(temporaryDump, migrationCount, latestMigration);
    phase = 'signed_deletion_ledger_export';
    await runLedgerCommand(['export', temporaryLedger, privateKeyPath]);
    phase = 'deletion_ledger_signature_check';
    await runLedgerCommand(['verify', temporaryLedger, publicKeyPath]);
    await copyPublicKey(temporaryPublicKey);
    phase = 'atomic_publish';
    await link(temporaryDump, destinationDump);
    publishedDump = true;
    await link(temporaryLedger, destinationLedger);
    publishedLedger = true;
    await link(temporaryPublicKey, destinationPublicKey);
    publishedPublicKey = true;
    await Promise.all([unlink(temporaryDump), unlink(temporaryLedger), unlink(temporaryPublicKey)]);
    const sha256 = {
      database_dump: await sha256File(destinationDump),
      deletion_ledger: await sha256File(destinationLedger),
      verification_key: await sha256File(destinationPublicKey),
    };
    const unsignedManifest: UnsignedBackupManifest = {
      schema_version: 2,
      backup_id: name,
      created_at: new Date().toISOString(),
      database_dump: `${name}.dump`,
      deletion_ledger: `${name}.ledger.json`,
      verification_key: `${name}.ledger-verification.pem`,
      migration_count: migrationCount,
      latest_migration: latestMigration,
      restore_verified: true,
      ledger_signature_verified: true,
      sha256,
    };
    const privateKey = await readPrivateArtifact(privateKeyPath, 16_384);
    await writeManifest(destinationManifest, signBackupManifest(unsignedManifest, privateKey));
    publishedManifest = true;
    const [dumpInfo, ledgerInfo, publicKeyInfo, manifestInfo] = await Promise.all([
      lstat(destinationDump),
      lstat(destinationLedger),
      lstat(destinationPublicKey),
      lstat(destinationManifest),
    ]);
    for (const info of [dumpInfo, ledgerInfo, publicKeyInfo, manifestInfo])
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.uid !== uid ||
        (info.mode & 0o777) !== 0o600
      )
        throw new Error('Local backup file is not private');
    process.stdout.write(
      `Verified local backup set: ${destinationDump} (${dumpInfo.size} bytes), ${destinationLedger}, ${destinationPublicKey}, ${destinationManifest}\n`,
    );
  } catch {
    await Promise.all([
      unlink(temporaryDump).catch(() => undefined),
      unlink(temporaryLedger).catch(() => undefined),
      unlink(temporaryPublicKey).catch(() => undefined),
      ...(publishedDump ? [unlink(destinationDump).catch(() => undefined)] : []),
      ...(publishedLedger ? [unlink(destinationLedger).catch(() => undefined)] : []),
      ...(publishedPublicKey ? [unlink(destinationPublicKey).catch(() => undefined)] : []),
      ...(publishedManifest ? [unlink(destinationManifest).catch(() => undefined)] : []),
    ]);
    process.stderr.write(
      `Local backup failed during ${phase}; no backup was retained. Check Docker, PostgreSQL readiness, and private directory permissions.\n`,
    );
    process.exitCode = 1;
  }
}

await main().catch(() => {
  process.stderr.write(
    'Backup operation failed; check the private artifact set and local database service.\n',
  );
  process.exitCode = 1;
});
