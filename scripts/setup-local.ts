import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const owner = randomBytes(32).toString('hex'),
  app = randomBytes(32).toString('hex'),
  sourceSecretKey = randomBytes(32).toString('base64');
const content = [
  'NODE_ENV=development',
  'HOST=127.0.0.1',
  'PORT=3000',
  'PUBLIC_URL=http://127.0.0.1:3000',
  `OWNER_DB_PASSWORD=${owner}`,
  `APP_DB_PASSWORD=${app}`,
  `DATABASE_URL=postgresql://context_app:${app}@127.0.0.1:5432/context`,
  `MIGRATION_DATABASE_URL=postgresql://context_owner:${owner}@127.0.0.1:5432/context`,
  `SOURCE_SECRET_ENCRYPTION_KEY=${sourceSecretKey}`,
  'DB_TLS=false',
  'ALLOWED_ORIGINS=',
  '',
].join('\n');
try {
  await writeFile('.env', content, { mode: 0o600, flag: 'wx' });
  process.stdout.write(
    'Created ignored local .env with random database credentials (0600). No values printed.\n',
  );
} catch {
  process.stderr.write(
    'Local setup did not overwrite .env. Keep existing configuration or move it before retrying.\n',
  );
  process.exitCode = 1;
}
