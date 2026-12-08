import { buildPublicGateway } from './index.js';
const server = buildPublicGateway(
  process.env.RELORY_PUBLIC_MCP_URL ?? '',
  process.env.RELORY_UPSTREAM_ORIGIN ?? 'http://127.0.0.1:3717',
  process.env.RELORY_EXPOSE_DASHBOARD === 'true'
    ? (process.env.RELORY_DASHBOARD_UPSTREAM_ORIGIN ?? 'http://127.0.0.1:3718')
    : undefined,
);
server.listen(3720, '127.0.0.1', () =>
  process.stdout.write(
    `Relory gateway listening on loopback. Public operator console ${process.env.RELORY_EXPOSE_DASHBOARD === 'true' ? 'enabled with separate browser authentication' : 'disabled'}.\n`,
  ),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close());
