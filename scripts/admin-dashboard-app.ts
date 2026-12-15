import { acceptsSetupHtml, setupPage } from './setup-page.js';
import { directComposeHtml, directComposeScript } from './direct-compose-page.js';
import type { ContextService } from '../packages/application/src/index.js';
import { AppError } from '../packages/domain/src/index.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import staticFiles from '@fastify/static';
import { z } from 'zod';
import { adminPublicOrigin } from './admin-dashboard-config.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function buildAdminDashboard(options: {
  token: string;
  origin: string;
  publicOrigin?: string;
  staticRoot: string;
  snapshot: () => Promise<unknown>;
  control?: { service: ContextService; publicMcpUrl: string };
}) {
  const app = Fastify({ logger: false, bodyLimit: 1024, requestTimeout: 5000 });
  app.setErrorHandler((error, _req, reply) => {
    reply
      .code(
        typeof error === 'object' &&
          error !== null &&
          'statusCode' in error &&
          [413, 429].includes(Number(error.statusCode))
          ? Number(error.statusCode)
          : error instanceof AppError
            ? error.status
            : error instanceof z.ZodError
              ? 400
              : 500,
      )
      .send({
        code:
          error instanceof AppError
            ? error.code
            : error instanceof z.ZodError
              ? 'INVALID_INPUT'
              : 'SERVICE_UNAVAILABLE',
      });
  });
  const publicOrigin = adminPublicOrigin(options.publicOrigin);
  const enrollmentEnabled =
    publicOrigin &&
    options.control &&
    new URL(options.control.publicMcpUrl).origin === publicOrigin;
  const origins = [options.origin, ...(publicOrigin ? [publicOrigin] : [])];
  const sessions = new Map<string, { until: number; origin: string }>();
  const requestOrigin = (host: string | undefined) => origins.find((o) => new URL(o).host === host);
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const setupCommand = async (origin: string, invite?: string) => {
    const bootstrap = await readFile(join(options.staticRoot, 'relory-setup.mjs'));
    const checksum = createHash('sha256').update(bootstrap).digest('hex');
    const args = invite ? ['install', origin, invite] : ['request', origin];
    return `( relory_setup=$(mktemp -d) || exit 1; trap 'rm -f "$relory_setup/install.mjs"; rmdir "$relory_setup"' EXIT; curl -fsS --proto '=https' --max-time 30 ${shellQuote(origin + '/relory-setup.mjs')} -o "$relory_setup/install.mjs" && [ "$(shasum -a 256 "$relory_setup/install.mjs" | cut -d ' ' -f 1)" = '${checksum}' ] && node "$relory_setup/install.mjs" ${args.map(shellQuote).join(' ')} )`;
  };
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        upgradeInsecureRequests: null,
      },
    },
  });
  await app.register(rateLimit, { max: 120, timeWindow: '1 minute' });
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (
      !requestOrigin(req.headers.host) ||
      (req.headers.origin && req.headers.origin !== requestOrigin(req.headers.host))
    )
      return reply.code(403).send({ code: 'FORBIDDEN' });
    if (req.method === 'POST' && req.headers.origin !== requestOrigin(req.headers.host))
      return reply.code(403).send({ code: 'FORBIDDEN' });
  });
  const cookieName = (host: string | undefined) =>
    requestOrigin(host) === publicOrigin && publicOrigin ? '__Host-relory_admin' : 'context_admin';
  const cookie = (value: string, maxAge: number, host: string | undefined) =>
    cookieName(host) === '__Host-relory_admin'
      ? `__Host-relory_admin=${value}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`
      : `context_admin=${value}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${maxAge}`;
  const key = (header: string | undefined, host: string | undefined) =>
    digest(
      header
        ?.split(';')
        .map((x) => x.trim())
        .find((x) => x.startsWith(cookieName(host) + '='))
        ?.slice(cookieName(host).length + 1) ?? '',
    ).toString('hex');
  const authorized = (header: string | undefined, host: string | undefined) => {
    const id = key(header, host),
      session = sessions.get(id);
    if (!session || session.until <= Date.now() || session.origin !== requestOrigin(host)) {
      sessions.delete(id);
      return false;
    }
    return true;
  };
  app.post(
    '/admin/login',
    { config: { rateLimit: { max: 8, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const body = z
        .object({ token: z.string().max(256).trim().min(32) })
        .strict()
        .safeParse(req.body);
      if (!body.success || !timingSafeEqual(digest(body.data.token), digest(options.token)))
        return reply.code(401).send({ code: 'UNAUTHENTICATED' });
      for (const [id, session] of sessions) if (session.until < Date.now()) sessions.delete(id);
      if (sessions.size >= 10) sessions.clear();
      const value = randomBytes(32).toString('base64url');
      sessions.set(digest(value).toString('hex'), {
        until: Date.now() + 3600000,
        origin: requestOrigin(req.headers.host)!,
      });
      return reply
        .header('Set-Cookie', cookie(value, 3600, req.headers.host))
        .send({ status: 'ok' });
    },
  );
  app.post('/admin/logout', async (req, reply) => {
    sessions.delete(key(req.headers.cookie, req.headers.host));
    return reply.header('Set-Cookie', cookie('', 0, req.headers.host)).send({ status: 'ok' });
  });
  app.get('/admin/snapshot', async (req, reply) => {
    if (!authorized(req.headers.cookie, req.headers.host)) {
      return reply.code(401).send({ code: 'UNAUTHENTICATED' });
    }
    try {
      return await options.snapshot();
    } catch {
      return reply.code(503).send({ code: 'SNAPSHOT_UNAVAILABLE' });
    }
  });
  await app.register(async (routes) => {
    routes.addHook('onRequest', async (request, reply) => {
      if (!authorized(request.headers.cookie, request.headers.host))
        return reply.code(401).send({ code: 'UNAUTHENTICATED' });
      if (!options.control) return reply.code(503).send({ code: 'CONTROL_UNAVAILABLE' });
    });
    routes.post('/admin/record', (request) =>
      options.control!.service.readOperatorMemory(request.body),
    );
    routes.get('/admin/workspace-reviews', () => options.control!.service.workspaceReviews());
    routes.post('/admin/workspace-reviews', (request) =>
      options.control!.service.reviewWorkspace(request.body),
    );
    routes.get('/admin/exploration/:project', async (request) =>
      options.control!.service.explorationControl((request.params as { project: string }).project),
    );
    routes.post('/admin/exploration/limits', async (request) =>
      options.control!.service.setExplorationLimits(request.body),
    );
    routes.post('/admin/exploration/exception', async (request) =>
      options.control!.service.setExplorationException(request.body),
    );
    routes.post('/admin/exploration/revoke', async (request) =>
      options.control!.service.revokeExplorationException(request.body),
    );
    routes.get('/admin/credentials', async () => ({
      ...(await options.control!.service.listCredentials()),
      mcp_url: options.control!.publicMcpUrl,
      enrollment_available: Boolean(enrollmentEnabled),
    }));
    routes.post('/admin/enrollment', async (_request, reply) => {
      if (!enrollmentEnabled || !publicOrigin)
        return reply.code(503).send({ code: 'CONTROL_UNAVAILABLE' });
      const { invite, expires_at } = await options.control!.service.createEnrollment(_request.body);
      return {
        expires_at,
        setup_command: await setupCommand(publicOrigin, invite),
      };
    });
    routes.get('/admin/access-requests', async (_request, reply) => {
      if (!enrollmentEnabled || !publicOrigin)
        return reply.code(503).send({ code: 'CONTROL_UNAVAILABLE' });
      const [requests, teams, setup_command] = await Promise.all([
        options.control!.service.listAccessRequests(),
        options.control!.service.listOnboardingTeams(),
        setupCommand(publicOrigin),
      ]);
      return { requests, teams, setup_command };
    });
    routes.post('/admin/access-requests', async (request, reply) => {
      if (!enrollmentEnabled) return reply.code(503).send({ code: 'CONTROL_UNAVAILABLE' });
      return options.control!.service.decideAccess(request.body);
    });
    routes.post('/admin/direct-compose/info', (request) =>
      options.control!.service.directComposeInfo(request.body),
    );
    routes.post('/admin/direct-compose/send', { bodyLimit: 20000 }, (request) =>
      options.control!.service.sendDirectCompose(request.body),
    );
    routes.get('/admin/handoff-access', () => options.control!.service.handoffAccess());
    routes.post('/admin/handoff-access', (request) =>
      options.control!.service.setHandoffAccess(request.body),
    );
    routes.get('/admin/handoff-drafts', async () => ({
      drafts: await options.control!.service.listDirectHandoffDrafts(),
    }));
    routes.post('/admin/handoff-drafts', async (request) =>
      options.control!.service.approveDirectHandoffDraft(request.body),
    );
    routes.post('/admin/credentials', async (request) =>
      options.control!.service.issueCredential(request.body, options.control!.publicMcpUrl),
    );
    routes.post('/admin/credentials/:id/revoke', async (request) =>
      options.control!.service.revokeCredential((request.params as { id: string }).id),
    );
  });
  app.post(
    '/enrollment/redeem',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req, reply) => {
      if (!enrollmentEnabled || !options.control || req.headers.origin !== publicOrigin)
        return reply.code(404).send({ code: 'NOT_FOUND' });
      return options.control.service.redeemEnrollment(req.body, options.control.publicMcpUrl);
    },
  );
  for (const [path, operation] of [
    ['/enrollment/request', 'requestAccess'],
    ['/enrollment/claim', 'claimAccess'],
  ] as const) {
    app.post(
      path,
      {
        config: {
          rateLimit: { max: operation === 'requestAccess' ? 8 : 60, timeWindow: '1 minute' },
        },
      },
      async (req, reply) => {
        if (!enrollmentEnabled || !options.control || req.headers.origin !== publicOrigin)
          return reply.code(404).send({ code: 'NOT_FOUND' });
        return options.control.service[operation](req.body);
      },
    );
  }
  app.get('/admin/direct-compose', async (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(directComposeHtml),
  );
  app.get('/admin/direct-compose.js', async (_request, reply) =>
    reply.type('text/javascript; charset=utf-8').send(directComposeScript),
  );
  app.get('/setup', async (req, reply) => {
    if (!enrollmentEnabled || !publicOrigin || requestOrigin(req.headers.host) !== publicOrigin)
      return reply.code(404).send({ code: 'NOT_FOUND' });
    const command = await setupCommand(publicOrigin);
    reply.header('Vary', 'Accept');
    return acceptsSetupHtml(req.headers.accept)
      ? reply.type('text/html; charset=utf-8').send(setupPage(command, publicOrigin))
      : reply.type('text/plain; charset=utf-8').send(command + '\n');
  });
  app.get('/relory-runtime.json', async () => {
    const runtime = await readFile(join(options.staticRoot, 'relory-runtime.mjs'));
    return { sha256: createHash('sha256').update(runtime).digest('hex') };
  });
  await app.register(staticFiles, {
    root: options.staticRoot,
    index: 'index.html',
    cacheControl: false,
  });
  return app;
}
