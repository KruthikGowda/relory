import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { readClaudePluginConnection } from './claude-plugin-runtime.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { uuid } from '../packages/domain/src/index.js';
import { newToken, readPrivateFile, tokenDigest } from '../packages/security/src/index.js';
import { loadNativeConnection, storeNativeConnection } from './native-connection.js';
import { operatorPool } from './operator-database.js';

const services = [
  { keychain: 'com.relory.native.v1', label: 'Native Codex and Pi' },
  { keychain: 'com.relory.managed.v1', label: 'Managed agents' },
  { keychain: 'com.relory.claude-plugin.v1', label: 'Claude Code plugin' },
] as const;
const claudeService = 'com.relory.claude-plugin.v1';

async function configureClaude(token: string) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      join(homedir(), '.local/bin/claude'),
      ['plugin', 'configure', 'relory@relory-team', '--values-stdin'],
      { stdio: ['pipe', 'ignore', 'ignore'], timeout: 20_000 },
    );
    child.stdin.on('error', () => {});
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error('Claude configuration failed')),
    );
    child.stdin.end(JSON.stringify({ api_token: token }) + '\n');
  });
}

const configSchema = z.strictObject({ endpoint: z.url(), organization: uuid, subject: uuid });
const renewalWindow = 7 * 24 * 60 * 60_000;
type Config = z.infer<typeof configSchema>;
type Pool = Awaited<ReturnType<typeof operatorPool>>;

async function authenticate(url: string, token: string) {
  const client = new Client({ name: 'relory-local-renewal', version: '1.0.0' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { redirect: 'error', headers: { Authorization: `Bearer ${token}` } },
      }),
      { timeout: 7000 },
    );
    await client.listTools(undefined, { timeout: 7000 });
  } finally {
    await client.close();
  }
}

async function credential(pool: Pool, config: Config, token: string, repair = false) {
  const row = (
    await pool.query(
      `SELECT c.id, c.expires_at, c.label
       FROM app.organization_credentials c
       JOIN app.organization_memberships m USING(organization_id,subject_id)
       JOIN app.subjects s ON s.organization_id=c.organization_id AND s.id=c.subject_id
       WHERE c.token_hash=$1 AND c.organization_id=$2 AND c.subject_id=$3
       AND c.revoked_at IS NULL AND NOT m.disabled AND NOT s.disabled
       AND 'context:read'=ANY(c.scopes) AND ($4 OR c.expires_at>now())`,
      [tokenDigest(token), config.organization, config.subject, repair],
    )
  ).rows[0];
  return row as { id: string; expires_at: Date; label: string } | undefined;
}

async function issue(
  pool: Pool,
  config: Config,
  currentId: string,
  nextToken: string,
  repair: boolean,
) {
  const result = await pool.query(
    `WITH renewed AS (
       INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at,label)
       SELECT $1,c.organization_id,c.subject_id,$2,c.scopes,
              clock_timestamp()+least(c.expires_at-c.created_at,interval '30 days'),c.label
       FROM app.organization_credentials c
       JOIN app.organization_memberships m USING(organization_id,subject_id)
       JOIN app.subjects s ON s.organization_id=c.organization_id AND s.id=c.subject_id
       WHERE c.id=$3 AND c.organization_id=$4 AND c.subject_id=$5
         AND c.revoked_at IS NULL AND NOT m.disabled AND NOT s.disabled
         AND 'context:read'=ANY(c.scopes) AND ($6 OR c.expires_at>now())
         AND c.expires_at>c.created_at AND c.expires_at<=clock_timestamp()+interval '7 days'
       RETURNING id,organization_id,subject_id
     )
     INSERT INTO app.credential_control_events(organization_id,subject_id,credential_id,action,operator_role)
     SELECT organization_id,subject_id,id,'issue',session_user FROM renewed`,
    [randomUUID(), tokenDigest(nextToken), currentId, config.organization, config.subject, repair],
  );
  if (result.rowCount !== 1) throw new Error('Connection can no longer renew');
}

async function renew(pool: Pool, config: Config, service: string, repair: boolean) {
  const endpoints = [config.endpoint];
  const read = () =>
    service === claudeService
      ? readClaudePluginConnection(config.endpoint, process.env)
      : loadNativeConnection(endpoints, undefined, service);
  const current = await read().catch(() => undefined);
  if (!current) return 'not configured';
  const active = await credential(pool, config, current.token, repair);
  if (!active) return 'needs setup';
  if (active.expires_at.getTime() - Date.now() > renewalWindow) return 'current';

  const pendingService = service + '.renewal';
  const pending = await loadNativeConnection(endpoints, undefined, pendingService).catch(
    () => undefined,
  );
  const staged = pending && (await credential(pool, config, pending.token));
  // Never resume a staged credential whose lifetime no longer extends the active Keychain item.
  const canRecover =
    staged && staged.expires_at > active.expires_at && staged.label === active.label;
  const token = canRecover && pending ? pending.token : newToken();
  if (!canRecover) {
    await storeNativeConnection(
      { url: config.endpoint, token },
      endpoints,
      undefined,
      pendingService,
    );
    await issue(pool, config, active.id, token, repair);
  }
  await authenticate(config.endpoint, token);
  const latest = await read();
  if (latest.token !== current.token) throw new Error('Connection changed during renewal');
  if (service === claudeService) await configureClaude(token);
  else await storeNativeConnection({ url: config.endpoint, token }, endpoints, undefined, service);
  if ((await read()).token !== token) throw new Error('Connection could not be read back');
  return 'renewed';
}

async function main() {
  const directory = process.argv[2];
  if (!directory) throw new Error('Private renewal config required');
  const config = configSchema.parse(
    JSON.parse((await readPrivateFile(join(directory, 'config.json'), 4096)).toString()),
  );
  const url = new URL(config.endpoint);
  if (
    url.protocol !== 'https:' ||
    url.pathname !== '/mcp' ||
    url.search ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error('Invalid endpoint');
  const workspace = new URL('../', import.meta.url);
  const endpoints = z
    .array(z.url())
    .parse(
      JSON.parse(
        await readFile(
          new URL('integrations/native/plugins/relory/scripts/approved-endpoints.json', workspace),
          'utf8',
        ),
      ),
    );
  if (!endpoints.includes(url.href)) throw new Error('Endpoint is outside the installed pilot');
  const database = new URL(process.env.MIGRATION_DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(database.hostname))
    throw new Error('Renewal requires the local operator database');
  const pool = await operatorPool();
  try {
    const repairClaude = process.argv[3] === '--repair-claude';
    for (const { keychain, label } of services) {
      if (repairClaude && keychain !== claudeService) continue;
      try {
        const status = await renew(pool, config, keychain, repairClaude);
        if (repairClaude && (status === 'not configured' || status === 'needs setup'))
          throw new Error('Claude repair requires a matching Relory credential');
        process.stdout.write(`${label}: ${status}.\n`);
      } catch {
        process.stderr.write(`${label}: Relory renewal failed.\n`);
        process.exitCode = 1;
      }
    }
  } finally {
    await pool.end();
  }
}

void main().catch(() => {
  process.stderr.write('Local Relory renewal could not run.\n');
  process.exitCode = 1;
});
