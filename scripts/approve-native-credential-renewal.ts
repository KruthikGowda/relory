import { z } from 'zod';
import { uuid } from '../packages/domain/src/index.js';
import { operatorPool } from './operator-database.js';

async function main() {
  const credential = uuid.parse(process.argv[2]);
  const days = z.coerce.number().int().min(8).max(90).parse(process.argv[3]);
  const pool = await operatorPool();
  try {
    const result = await pool.query(
      `WITH opt_in AS (
       UPDATE app.organization_credentials
       SET renew_until=clock_timestamp()+make_interval(days=>$2)
       WHERE id=$1 AND app.organization_credential_live(id,'context:read')
         AND renew_until IS NULL AND expires_at<clock_timestamp()+make_interval(days=>$2)
       RETURNING organization_id, subject_id, id, renew_until
       ), audit AS (
       INSERT INTO app.credential_control_events(organization_id,subject_id,credential_id,action,operator_role)
       SELECT organization_id,subject_id,id,'renewal_enable',session_user FROM opt_in
       )
       SELECT renew_until FROM opt_in`,
      [credential, days],
    );
    if (result.rowCount !== 1) throw new Error('Eligible credential unavailable');
    process.stdout.write(
      `Relory renewal approved through ${new Date(result.rows[0]!.renew_until).toISOString()}.\n`,
    );
  } finally {
    await pool.end();
  }
}
void main().catch(() => {
  process.stderr.write('Relory renewal approval did not complete.\n');
  process.exitCode = 1;
});
