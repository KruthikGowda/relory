import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  signBackupManifest,
  type UnsignedBackupManifest,
  verifyBackupManifest,
} from '../scripts/backup-manifest.js';

function keyPair(): { privateKey: Buffer; publicKey: Buffer } {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKey: Buffer.from(pair.privateKey.export({ format: 'pem', type: 'pkcs8' })),
    publicKey: Buffer.from(pair.publicKey.export({ format: 'pem', type: 'spki' })),
  };
}

function unsignedManifest(): UnsignedBackupManifest {
  const digest = createHash('sha256').update('verified artifact').digest('hex');
  return {
    schema_version: 2,
    backup_id: 'context-20261111-181030271Z-45ecd19d',
    created_at: '2026-11-11T18:10:30.271Z',
    database_dump: 'context-20261111-181030271Z-45ecd19d.dump',
    deletion_ledger: 'context-20261111-181030271Z-45ecd19d.ledger.json',
    verification_key: 'context-20261111-181030271Z-45ecd19d.ledger-verification.pem',
    migration_count: 54,
    latest_migration: '054_context_feedback',
    restore_verified: true,
    ledger_signature_verified: true,
    sha256: {
      database_dump: digest,
      deletion_ledger: digest,
      verification_key: digest,
    },
  };
}

describe('backup manifest signatures', () => {
  it('verifies the signed manifest with the trusted key', () => {
    const keys = keyPair();
    const manifest = signBackupManifest(unsignedManifest(), keys.privateKey);

    expect(verifyBackupManifest(manifest, keys.publicKey)).toBe(true);
  });

  it('rejects an edited artifact hash even when the hash itself is validly formatted', () => {
    const keys = keyPair();
    const manifest = signBackupManifest(unsignedManifest(), keys.privateKey);
    const attackerRecomputedManifest = {
      ...manifest,
      sha256: {
        ...manifest.sha256,
        database_dump: createHash('sha256').update('tampered dump').digest('hex'),
      },
    };

    expect(verifyBackupManifest(attackerRecomputedManifest, keys.publicKey)).toBe(false);
  });

  it('rejects a signature from a key other than the independently trusted key', () => {
    const signer = keyPair();
    const otherKey = keyPair();
    const manifest = signBackupManifest(unsignedManifest(), signer.privateKey);

    expect(verifyBackupManifest(manifest, otherKey.publicKey)).toBe(false);
  });

  it('rejects unknown fields instead of silently dropping unsigned content', () => {
    const keys = keyPair();
    const manifest = signBackupManifest(unsignedManifest(), keys.privateKey);

    expect(() =>
      verifyBackupManifest(
        { ...manifest, unreviewed_metadata: 'not covered by schema' },
        keys.publicKey,
      ),
    ).toThrow();
  });
});
