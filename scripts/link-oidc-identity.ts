import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { externalIdentityDigest } from '../packages/security/src/index.js';
import { operatorPool } from './operator-database.js';

async function linkIdentity() {
  const issuer = process.env.OIDC_ISSUER;
  const [organizationId, subjectId] = process.argv.slice(2);
  if (!issuer || !organizationId || !subjectId || process.argv.length !== 4)
    throw new Error('Configure OIDC_ISSUER and provide organization and platform subject UUIDs');
  const terminal = createInterface({ input: stdin, output: stdout });
  const externalSubject = await terminal.question(
    'OIDC subject to link (input is not echoed to logs): ',
  );
  terminal.close();
  if (!externalSubject || externalSubject.length > 512) throw new Error('Invalid OIDC subject');
  const identityHash = externalIdentityDigest(issuer, externalSubject);
  const pool = await operatorPool();
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const linked = await client.query(
        `INSERT INTO app.external_identities(organization_id,issuer,identity_hash,subject_id)
         SELECT $1,$2,$3,u.id FROM app.subjects u
         WHERE u.organization_id=$1 AND u.id=$4 AND NOT u.disabled
         RETURNING subject_id`,
        [organizationId, issuer, identityHash, subjectId],
      );
      if (linked.rowCount !== 1) throw new Error('Subject unavailable or identity already linked');
      await client.query(
        `INSERT INTO app.external_identity_events(organization_id,subject_id,issuer,identity_hash,operation)
         VALUES($1,$2,$3,$4,'linked')`,
        [organizationId, subjectId, issuer, identityHash],
      );
      await client.query('COMMIT');
      process.stdout.write(
        'Identity linked. No provider subject or token was written to output.\n',
      );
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
linkIdentity().catch(() => {
  process.stderr.write(
    'Identity link failed. Verify the operator database, subject, and unique mapping.\n',
  );
  process.exitCode = 1;
});
