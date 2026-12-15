import { serveOrganizationMcp, executeOrganization } from './organization-mcp.js';
import type { OrganizationPrincipal } from '../../../packages/application/src/organization-access.js';
import { randomBytes } from 'node:crypto';
import Fastify, { LogController, type FastifyRequest } from 'fastify';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import {
  AppError,
  uuid,
  reviewSchema,
  sourceCandidateSchema,
  sourcePathRemovalSchema,
  scopes as domainScopes,
  type Principal,
} from '../../../packages/domain/src/index.js';
import { ContextService } from '../../../packages/application/src/index.js';
import type { Database } from '../../../packages/storage/src/index.js';
import {
  assertSafe,
  decryptSourceSecret,
  verifyGitLabWebhookSignature,
} from '../../../packages/security/src/index.js';
import type { AccessTokenVerifier } from '../../../packages/security/src/index.js';
import { execute, toolSchemas, type ToolName } from './operations.js';
import { serveMcp } from './mcp.js';
import { createDatabaseRateLimitStore } from './rate-limit-store.js';

const webhookBodies = new WeakMap<FastifyRequest, Buffer>();

const gitlabPushSchema = z.object({
  object_kind: z.literal('push'),
  after: z.string().regex(/^([a-f0-9]{40}|[a-f0-9]{64})$/),
  ref: z
    .string()
    .min(12)
    .max(256)
    .refine(
      (value) =>
        value.startsWith('refs/heads/') &&
        [...value].every((character) => {
          const code = character.codePointAt(0) ?? 0;
          return code >= 32 && code !== 127;
        }),
    ),
  project: z.object({
    path_with_namespace: z.string().trim().min(1).max(200),
  }),
});

export interface AppOptions {
  db: Database;
  publicUrl: string;
  directComposeOrigin?: string;
  allowedOrigins?: string[];
  trustedProxyAddresses?: string[];
  rateLimitHmacKey?: Uint8Array;
  logger?: boolean;
  logStream?: { write(message: string): void };
  rateLimit?: number;
  sessionRateLimit?: number;
  sourceSecretEncryptionKey?: Uint8Array;
  accessTokenVerifier?: AccessTokenVerifier;
  authorizationServer?: string;
  oidcScopePrefix?: string;
}
export async function buildApp(options: AppOptions) {
  if (
    Boolean(options.authorizationServer) !== Boolean(options.accessTokenVerifier) ||
    (options.oidcScopePrefix !== undefined && !options.authorizationServer)
  )
    throw new Error('OIDC issuer metadata and token verifier must be configured together');
  const publicUrl = new URL(options.publicUrl);
  const app = Fastify({
    logger: options.logger
      ? {
          level: 'info',
          ...(options.logStream ? { stream: options.logStream } : {}),
          redact: ['req.headers.authorization', 'req.body', 'res.body'],
          serializers: {
            err: () => ({ type: 'Error', message: 'redacted', stack: 'redacted' }),
            req: () => ({ redacted: true }),
            res: () => ({ redacted: true }),
          },
        }
      : false,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 32768,
    requestTimeout: 10000,
    connectionTimeout: 10000,
    trustProxy: options.trustedProxyAddresses?.length ? options.trustedProxyAddresses : false,
  });
  const compose = options.directComposeOrigin ? new URL(options.directComposeOrigin) : undefined;
  if (
    compose &&
    (compose.protocol !== 'https:' ||
      compose.username ||
      compose.password ||
      compose.pathname !== '/' ||
      compose.search ||
      compose.hash)
  ) {
    throw new Error('RELORY_DIRECT_COMPOSE_ORIGIN must be an HTTPS origin');
  }
  const service = new ContextService(
    options.db,
    options.accessTokenVerifier,
    publicUrl.origin,
    compose?.origin,
  );
  await app.register(helmet, {
    global: true,
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
  });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (request.headers.host !== publicUrl.host) throw new AppError('INVALID_HOST', 403);
    const origin = request.headers.origin;
    if (origin && !options.allowedOrigins?.includes(origin))
      throw new AppError('INVALID_ORIGIN', 403);
    if (request.headers['content-encoding']) throw new AppError('UNSUPPORTED_ENCODING', 415);
  });
  const rateLimitHmacKey = options.rateLimitHmacKey ?? randomBytes(32);
  await app.register(rateLimit, {
    max: options.rateLimit ?? 1200,
    timeWindow: '1 minute',
    keyGenerator: (request) => `ip:${request.ip}`,
    store: createDatabaseRateLimitStore(options.db, rateLimitHmacKey),
    allowList: (request) => ['/health/live', '/health/ready'].includes(request.url.split('?')[0]!),
    errorResponseBuilder: () => ({ statusCode: 429, status: 'error', code: 'RATE_LIMITED' }),
  });
  app.addHook('preParsing', async (request, _reply, payload) => {
    if (!request.url.startsWith('/integrations/gitlab/')) return payload;
    const chunks: Buffer[] = [];
    let size = 0;
    payload.on('data', (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size <= 131072) chunks.push(bytes);
    });
    payload.on('end', () => {
      if (size <= 131072) webhookBodies.set(request, Buffer.concat(chunks));
    });
    return payload;
  });
  app.setErrorHandler((error, request, reply) => {
    const httpStatus =
      typeof error === 'object' && error !== null && 'statusCode' in error
        ? error.statusCode
        : undefined;
    const code =
      error instanceof AppError
        ? error.code
        : error instanceof z.ZodError
          ? 'INVALID_INPUT'
          : httpStatus === 413
            ? 'REQUEST_TOO_LARGE'
            : httpStatus === 429
              ? 'RATE_LIMITED'
              : httpStatus === 400
                ? 'INVALID_INPUT'
                : 'SERVICE_UNAVAILABLE';
    const status =
      error instanceof AppError
        ? error.status
        : error instanceof z.ZodError
          ? 400
          : httpStatus === 413
            ? 413
            : httpStatus === 429
              ? 429
              : httpStatus === 400
                ? 400
                : 503;
    if (
      status === 401 ||
      (status === 403 && error instanceof AppError && error.code === 'FORBIDDEN')
    ) {
      const project = uuid.safeParse((request.params as { project?: unknown }).project);
      if (project.success && options.authorizationServer) {
        const metadata = new URL(
          `/.well-known/oauth-protected-resource/mcp/projects/${project.data}`,
          publicUrl,
        );
        const route = request.routeOptions.url ?? '';
        const requiredScopes = route.includes('/mcp/projects/')
          ? ['context:read']
          : route.endsWith('/explore_context') ||
              (route.endsWith('/read_context') &&
                (request.body as { discovery_scope?: unknown } | undefined)?.discovery_scope ===
                  'authorized_projects')
            ? ['context:read', 'context:explore']
            : route.endsWith('/start_task')
              ? ['context:read', 'work:write']
              : route.includes('propose_context')
                ? ['context:publish']
                : route.includes('feedback_context')
                  ? ['context:read', 'context:publish']
                  : route.includes('manage_work')
                    ? ['work:write']
                    : route.includes('/review') || route.includes('review_context')
                      ? ['context:review']
                      : ['context:read'];
        const advertisedScope = requiredScopes
          .map((scope) => (options.oidcScopePrefix ? `${options.oidcScopePrefix}/${scope}` : scope))
          .join(' ');
        reply.header(
          'WWW-Authenticate',
          `Bearer resource_metadata="${metadata.href}", scope="${advertisedScope}"${status === 403 ? ', error="insufficient_scope"' : ''}`,
        );
      } else reply.header('WWW-Authenticate', 'Bearer realm="relory"');
    }
    app.log.warn({ code, requestId: request.id, status }, 'request rejected');
    void reply
      .code(status)
      .send({ schema_version: 1, status: 'error', code, request_id: request.id });
  });
  app.setNotFoundHandler((_request, reply) => {
    void reply.code(404).send({ status: 'error', code: 'NOT_FOUND' });
  });
  app.get('/health/live', async () => ({ status: 'ok' }));
  app.get('/health/ready', async (_request, reply) => {
    try {
      const result = await options.db.query('SELECT app.health_ready_096() AS ready');
      if (result.rows[0]?.ready !== true) throw new Error('Service not ready');
      return { status: 'ok' };
    } catch {
      reply.code(503);
      return { status: 'unavailable' };
    }
  });
  app.post('/integrations/gitlab/:source', { bodyLimit: 131072 }, async (request, reply) => {
    const sourceId = uuid.safeParse((request.params as { source?: unknown }).source);
    const event = request.headers['x-gitlab-event'];
    const delivery = z.uuid().safeParse(request.headers['webhook-id']);
    const timestamp = request.headers['webhook-timestamp'];
    const signature = request.headers['webhook-signature'];
    if (
      !sourceId.success ||
      event !== 'Push Hook' ||
      !delivery.success ||
      typeof timestamp !== 'string' ||
      typeof signature !== 'string' ||
      signature.length > 4096
    )
      throw new AppError('UNAUTHENTICATED', 401);
    if (!options.sourceSecretEncryptionKey) throw new AppError('SOURCE_SIGNING_UNAVAILABLE', 503);
    const material = await options.db.query(
      'SELECT nonce,ciphertext,auth_tag FROM app.gitlab_signing_material($1)',
      [sourceId.data],
    );
    const envelope = material.rows[0];
    if (!envelope) throw new AppError('UNAUTHENTICATED', 401);
    const signingKey = decryptSourceSecret(
      {
        nonce: Buffer.from(envelope.nonce as Uint8Array),
        ciphertext: Buffer.from(envelope.ciphertext as Uint8Array),
        tag: Buffer.from(envelope.auth_tag as Uint8Array),
      },
      options.sourceSecretEncryptionKey,
    );
    const rawBody = webhookBodies.get(request);
    if (
      !rawBody ||
      !verifyGitLabWebhookSignature({
        signingKey,
        messageId: delivery.data,
        timestamp,
        rawBody,
        signatures: signature,
      })
    )
      throw new AppError('UNAUTHENTICATED', 401);
    const push = gitlabPushSchema.parse(request.body);
    // Provider signatures authenticate delivery, not the safety of branch/project
    // names. Scan only metadata we persist; commit messages and personal fields
    // from the provider payload are deliberately discarded.
    await assertSafe({ source_ref: push.project.path_with_namespace, branch: push.ref });
    const result = await options.db.query(
      'SELECT app.accept_gitlab_push($1,$2,$3,$4,$5,$6) AS accepted',
      [sourceId.data, delivery.data, push.project.path_with_namespace, event, push.after, push.ref],
    );
    const accepted = result.rows[0]?.accepted;
    if (typeof accepted !== 'boolean') throw new AppError('UNAUTHENTICATED', 401);
    reply.code(accepted ? 202 : 200);
    return { status: 'ok', accepted: true, duplicate: !accepted };
  });
  if (options.authorizationServer) {
    app.get(
      '/.well-known/oauth-protected-resource/mcp/projects/:project',
      async (request, reply) => {
        const project = uuid.safeParse((request.params as { project?: unknown }).project);
        if (!project.success) throw new AppError('NOT_FOUND', 404);
        reply.header('Cache-Control', 'public, max-age=300');
        return {
          resource: new URL(`/mcp/projects/${project.data}`, publicUrl).href,
          authorization_servers: [options.authorizationServer],
          scopes_supported: domainScopes
            .filter((scope) => scope !== 'context:read_restricted')
            .map((scope) =>
              options.oidcScopePrefix ? `${options.oidcScopePrefix}/${scope}` : scope,
            ),
          bearer_methods_supported: ['header'],
          resource_name: 'Relory MCP',
        };
      },
    );
  }

  await app.register(async (organizationRoutes) => {
    const identities = new WeakMap<FastifyRequest, OrganizationPrincipal>();
    const limiter = organizationRoutes.createRateLimit({
      max: options.sessionRateLimit ?? options.rateLimit ?? 300,
      timeWindow: '1 minute',
      keyGenerator: (request) =>
        `organization:${identities.get(request)?.credentialId ?? 'unauthenticated'}`,
    });
    organizationRoutes.addHook('onRequest', async (request) => {
      identities.set(
        request,
        await service.authenticateOrganization(request.headers.authorization),
      );
    });
    organizationRoutes.addHook('preHandler', async (request) => {
      const outcome = await limiter(request);
      if (!outcome.isAllowed && outcome.isExceeded) throw new AppError('RATE_LIMITED', 429);
    });
    organizationRoutes.post('/mcp', { bodyLimit: 65536 }, async (request, reply) => {
      await serveOrganizationMcp(service, identities.get(request)!, request, reply);
    });
    for (const [route, operation] of [
      ['/v1/ticket_threads', 'ticketThreadRead'],
      ['/v1/ticket_thread_update', 'ticketThreadWrite'],
    ] as const) {
      organizationRoutes.post(route, async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        const principal = identities.get(request)!;
        let outcome = 'error';
        try {
          const result = await service[operation](principal, request.body);
          outcome = 'ok';
          return { schema_version: 1, status: 'ok', ...result };
        } catch (error) {
          if (error instanceof z.ZodError || (error instanceof AppError && error.status < 500))
            outcome = 'denied';
          throw error;
        } finally {
          await service.recordOrganizationActivity(
            principal,
            'rest.' + route.split('/').at(-1),
            'other',
            outcome,
          );
        }
      });
    }
    organizationRoutes.post('/v1/context_hook', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const p = identities.get(request)!;
      const reported = request.headers['x-relory-harness'];
      const family =
        typeof reported === 'string' && ['claude', 'codex', 'pi', 'chatgpt'].includes(reported)
          ? reported
          : 'unknown';
      let outcome = 'error';
      try {
        const result = await executeOrganization(
          service,
          p,
          'context_hook',
          request.body,
          'rest',
          request.headers['x-relory-ticket-brief'] === '1',
        );
        outcome = 'ok';
        return { schema_version: 1, status: 'ok', ...result };
      } catch (error) {
        if (error instanceof AppError && error.status < 500) outcome = 'denied';
        throw error;
      } finally {
        await service.recordOrganizationActivity(p, 'rest.context_hook', family, outcome);
      }
    });
  });

  // All project data routes are in one encapsulated plugin with mandatory auth before body parsing.
  await app.register(async (protectedRoutes) => {
    protectedRoutes.addHook('onSend', async (_request, reply, payload) => {
      reply.header('Cache-Control', 'no-store');
      return payload;
    });
    const sessionLimiter = protectedRoutes.createRateLimit({
      max: options.sessionRateLimit ?? options.rateLimit ?? 300,
      timeWindow: '1 minute',
      keyGenerator: (request) => {
        const principal = principals.get(request);
        return `session:${principal?.sessionId ?? 'unauthenticated'}`;
      },
    });
    protectedRoutes.addHook('onRequest', async (request) => {
      const project = uuid.safeParse((request.params as { project?: unknown }).project);
      if (!project.success) throw new AppError('UNAUTHENTICATED', 401);
      const principal = await service.authenticate(request.headers.authorization, project.data);
      principals.set(request, principal);
    });
    protectedRoutes.addHook('preHandler', async (request) => {
      const outcome = await sessionLimiter(request);
      if (!outcome.isAllowed && outcome.isExceeded) throw new AppError('RATE_LIMITED', 429);
    });
    for (const name of Object.keys(toolSchemas) as ToolName[]) {
      protectedRoutes.post(`/v1/projects/:project/${name}`, async (request) => {
        const p = principals.get(request)!;
        return {
          schema_version: 1,
          status: 'ok',
          ...(await execute(service, p, name, request.body)),
        };
      });
    }
    protectedRoutes.post('/v1/projects/:project/source-candidates', async (request) => {
      const principal = principals.get(request)!;
      const input = sourceCandidateSchema.parse(request.body);
      return {
        schema_version: 1,
        status: 'ok',
        ...(await service.proposeSource(principal, input)),
      };
    });
    protectedRoutes.post('/v1/projects/:project/source-path-removals', async (request) => {
      const principal = principals.get(request)!;
      const input = sourcePathRemovalSchema.parse(request.body);
      return {
        schema_version: 1,
        status: 'ok',
        ...(await service.removeSourcePath(principal, input)),
      };
    });
    protectedRoutes.post('/v1/projects/:project/records/:id/review', async (request) => {
      await assertSafe(request.body);
      const input = reviewSchema.parse(request.body);
      const id = uuid.parse((request.params as { id: string }).id);
      return {
        schema_version: 1,
        status: 'ok',
        ...(await service.review(
          principals.get(request)!,
          id,
          input.expected_version,
          input.state,
        )),
      };
    });
    protectedRoutes.post('/mcp/projects/:project', async (request, reply) => {
      const principal = principals.get(request)!;
      if (!principal.scopes.includes('context:read')) throw new AppError('FORBIDDEN', 403);
      await serveMcp(service, principal, request, reply);
    });
  });
  await app.ready();
  return app;
}
const principals = new WeakMap<FastifyRequest, Principal>();
