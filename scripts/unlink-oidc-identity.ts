import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { externalIdentityDigest } from '../packages/security/src/index.js';
import { operatorPool } from './operator-database.js';

async function unlinkIdentity() {
  const issuer = process.env.OIDC_ISSUER;
  const organizationId = process.argv[2];
  if (!issuer || !organizationId || process.argv.length !== 3)
    throw new Error('Configure OIDC_ISSUER and provide an organization UUID');
  const terminal = createInterface({ input: stdin, output: stdout });
  const externalSubject = await terminal.question('OIDC subject to unlink: ');
  terminal.close();
  if (!externalSubject || externalSubject.length > 512) throw new Error('Invalid OIDC subject');
  const identityHash = externalIdentityDigest(issuer, externalSubject);
  const pool = await operatorPool();
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const removed = await client.query(
        `DELETE FROM app.external_identities WHERE organization_id=$1 AND issuer=$2 AND identity_hash=$3
         RETURNING organization_id,subject_id,issuer,identity_hash`,
        [organizationId, issuer, identityHash],
      );
      const identity = removed.rows[0];
      if (!identity) throw new Error('Identity link not found');
      await client.query(
        `INSERT INTO app.external_identity_events(organization_id,subject_id,issuer,identity_hash,operation)
         VALUES($1,$2,$3,$4,'unlinked')`,
        [identity.organization_id, identity.subject_id, identity.issuer, identity.identity_hash],
      );
      await client.query('COMMIT');
      process.stdout.write('Identity unlinked; its OIDC sessions are no longer authorized.\n');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
unlinkIdentity().catch(() => {
  process.stderr.write('Identity unlink failed. Verify the operator database and identity link.\n');
  process.exitCode = 1;
});
