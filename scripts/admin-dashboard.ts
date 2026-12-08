import { connectDatabase } from '../packages/storage/src/index.js';
import { ContextService } from '../packages/application/src/index.js';
import { mkdir, open } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { assertPrivateDirectory, readPrivateFile } from '../packages/security/src/index.js';
import { buildAdminDashboard } from './admin-dashboard-app.js';
import { adminDashboardBinding, adminPublicOrigin } from './admin-dashboard-config.js';
import { uuid } from '../packages/domain/src/index.js';
import { readAdminObservations } from './admin-observations.js';
const binding = adminDashboardBinding(process.env.RELORY_ADMIN_PORT);
const directory = resolve('.local/admin');
await mkdir(directory, { recursive: true, mode: 0o700 });
await assertPrivateDirectory(directory);
const tokenPath = resolve(directory, 'login-token');
try {
  const file = await open(tokenPath, 'wx', 0o600);
  try {
    await file.writeFile(randomBytes(32).toString('base64url'));
  } finally {
    await file.close();
  }
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
}
const token = (await readPrivateFile(tokenPath, 256)).toString('utf8');
if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid private admin token file');
const readSnapshot = async () =>
  JSON.parse(
    (await readPrivateFile(resolve(directory, 'snapshot.json'), 2_000_000)).toString('utf8'),
  ) as {
    organization_id: unknown;
    projects?: { id: string }[];
    sessions?: { id: string; project_id: string; subject_id: string }[];
  };
const pinnedOrganization = uuid.parse((await readSnapshot()).organization_id);
const controlFile = process.env.RELORY_CONTROL_DATABASE_FILE;
const controlDb = controlFile
  ? await connectDatabase(
      (await readPrivateFile(resolve(controlFile), 16384)).toString('utf8').trim(),
      process.env.DB_TLS === 'true',
      process.env.DB_CA_FILE,
      2,
    )
  : undefined;
if (
  controlDb &&
  (await new ContextService(controlDb).credentialControlOrganization()) !== pinnedOrganization
) {
  await controlDb.close();
  throw new Error('Control organization does not match dashboard');
}
const publicMcpUrl = process.env.RELORY_PUBLIC_MCP_URL;
const publicOrigin = adminPublicOrigin(process.env.RELORY_ADMIN_PUBLIC_ORIGIN);
if (controlDb && !publicMcpUrl) throw new Error('Public MCP URL required for credential control');
const app = await buildAdminDashboard({
  token,
  ...(controlDb && publicMcpUrl
    ? { control: { service: new ContextService(controlDb), publicMcpUrl } }
    : {}),
  origin: binding.origin,
  ...(publicOrigin ? { publicOrigin } : {}),
  staticRoot: resolve('apps/admin/dist'),
  snapshot: async () => {
    const snapshot = await readSnapshot();
    if (snapshot.organization_id !== pinnedOrganization)
      throw new Error('Snapshot organization changed');
    return {
      ...snapshot,
      observations: await readAdminObservations(resolve(directory, 'observations.json'), snapshot),
    };
  },
});
await app.listen({ host: binding.host, port: binding.port });
process.stdout.write(`Admin dashboard: ${binding.origin}. Login token file: ${tokenPath}\n`);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    void app.close().finally(() => controlDb?.close());
  });
