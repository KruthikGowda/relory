import { operatorProfileSchema } from './operator-profile-schema.js';
import { assertSafe } from '../packages/security/src/index.js';
import { operatorPool } from './operator-database.js';

// Read approved identity labels on stdin, without shell interpolation.
let input = '';
for await (const chunk of process.stdin) {
  input += String(chunk);
  if (Buffer.byteLength(input) > 4096) throw new Error('Profile input too large');
}
try {
  const profile = operatorProfileSchema.parse(JSON.parse(input));
  await assertSafe({ display_name: profile.display_name, username: profile.username });
  const pool = await operatorPool();
  try {
    await pool.query(
      `INSERT INTO app.operator_subject_profiles(organization_id,subject_id,display_name,username,identity_provider,provider_host,provider_user_id)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(organization_id,subject_id) DO UPDATE SET display_name=excluded.display_name,username=excluded.username,identity_provider=excluded.identity_provider,provider_host=excluded.provider_host,provider_user_id=excluded.provider_user_id,updated_at=clock_timestamp()`,
      [
        profile.organization_id,
        profile.subject_id,
        profile.display_name,
        profile.username,
        profile.identity_provider,
        profile.provider_host ?? null,
        profile.provider_user_id ?? null,
      ],
    );
    process.stdout.write(
      'Operator directory profile saved. Memberships and credentials unchanged.\n',
    );
  } finally {
    await pool.end();
  }
} catch {
  process.stderr.write('Profile update failed. Check input and operator connection.\n');
  process.exitCode = 1;
}
