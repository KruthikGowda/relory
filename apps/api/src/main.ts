import { connectDatabase } from '../../../packages/storage/src/index.js';
import { buildApp } from './app.js';
import { loadRuntimeConfig } from './config.js';
import { discoverAccessTokenVerifier } from '../../../packages/security/src/index.js';

async function main() {
  let db: Awaited<ReturnType<typeof connectDatabase>> | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      try {
        await app?.close();
      } catch {
        process.stderr.write('API HTTP shutdown encountered an error.\n');
        process.exitCode = 1;
      }
      try {
        await db?.close();
      } catch {
        process.stderr.write('API database shutdown encountered an error.\n');
        process.exitCode = 1;
      }
    })();
    return closePromise;
  };

  try {
    const c = await loadRuntimeConfig();
    const accessTokenVerifier = c.OIDC_ISSUER
      ? await discoverAccessTokenVerifier(c.OIDC_ISSUER, c.OIDC_SCOPE_PREFIX)
      : undefined;
    db = await connectDatabase(c.DATABASE_URL, c.DB_TLS === 'true', c.DB_CA_FILE, c.dbPoolMax);
    app = await buildApp({
      db,
      publicUrl: c.PUBLIC_URL,
      ...(c.RELORY_DIRECT_COMPOSE_ORIGIN
        ? { directComposeOrigin: c.RELORY_DIRECT_COMPOSE_ORIGIN }
        : {}),
      allowedOrigins: c.allowedOrigins,
      trustedProxyAddresses: c.trustedProxyAddresses,
      ...(c.rateLimitHmacKey ? { rateLimitHmacKey: c.rateLimitHmacKey } : {}),
      logger: true,
      rateLimit: c.rateLimit,
      sessionRateLimit: c.sessionRateLimit,
      ...(c.sourceSecretEncryptionKey
        ? { sourceSecretEncryptionKey: c.sourceSecretEncryptionKey }
        : {}),
      ...(accessTokenVerifier ? { accessTokenVerifier } : {}),
      ...(c.OIDC_ISSUER ? { authorizationServer: c.OIDC_ISSUER } : {}),
      ...(c.OIDC_SCOPE_PREFIX ? { oidcScopePrefix: c.OIDC_SCOPE_PREFIX } : {}),
    });
    let stopping = false;
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => {
        stopping = true;
        void close();
      });
    if (!stopping) await app.listen({ host: c.HOST, port: c.PORT });
    if (stopping) await close();
  } catch (error) {
    await close();
    throw error;
  }
}
main().catch(() => {
  process.stderr.write('Startup failed. Check configuration, database role and connectivity.\n');
  process.exitCode = 1;
});
