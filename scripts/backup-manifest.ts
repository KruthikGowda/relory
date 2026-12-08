import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { z } from 'zod';

const backupIdPattern = /^context-\d{8}-\d{9}Z-[0-9a-f]{8}$/;

export const backupManifestSchema = z.strictObject({
  schema_version: z.literal(2),
  backup_id: z.string().regex(backupIdPattern),
  created_at: z.iso.datetime({ offset: true }),
  database_dump: z.string(),
  deletion_ledger: z.string(),
  verification_key: z.string(),
  migration_count: z.number().int().positive().max(1000),
  latest_migration: z.string().regex(/^\d{3}_[a-z0-9_]+$/),
  restore_verified: z.literal(true),
  ledger_signature_verified: z.literal(true),
  sha256: z.strictObject({
    database_dump: z.string().regex(/^[0-9a-f]{64}$/),
    deletion_ledger: z.string().regex(/^[0-9a-f]{64}$/),
    verification_key: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  signature: z
    .string()
    .length(88)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
});

export type BackupManifest = z.infer<typeof backupManifestSchema>;
export type UnsignedBackupManifest = Omit<BackupManifest, 'signature'>;

export function serializeUnsignedManifest(manifest: UnsignedBackupManifest): string {
  return JSON.stringify({
    schema_version: manifest.schema_version,
    backup_id: manifest.backup_id,
    created_at: manifest.created_at,
    database_dump: manifest.database_dump,
    deletion_ledger: manifest.deletion_ledger,
    verification_key: manifest.verification_key,
    migration_count: manifest.migration_count,
    latest_migration: manifest.latest_migration,
    restore_verified: manifest.restore_verified,
    ledger_signature_verified: manifest.ledger_signature_verified,
    sha256: {
      database_dump: manifest.sha256.database_dump,
      deletion_ledger: manifest.sha256.deletion_ledger,
      verification_key: manifest.sha256.verification_key,
    },
  });
}

export function signBackupManifest(
  manifest: UnsignedBackupManifest,
  privateKey: Buffer,
): BackupManifest {
  const signature = sign(
    null,
    Buffer.from(serializeUnsignedManifest(manifest)),
    createPrivateKey(privateKey),
  ).toString('base64');
  return backupManifestSchema.parse({ ...manifest, signature });
}

export function verifyBackupManifest(value: unknown, trustedPublicKey: Buffer): boolean {
  const manifest = backupManifestSchema.parse(value);
  const { signature, ...unsignedManifest } = manifest;
  const signatureBytes = Buffer.from(signature, 'base64');
  return (
    signatureBytes.length === 64 &&
    signatureBytes.toString('base64') === signature &&
    verify(
      null,
      Buffer.from(serializeUnsignedManifest(unsignedManifest)),
      createPublicKey(trustedPublicKey),
      signatureBytes,
    )
  );
}
