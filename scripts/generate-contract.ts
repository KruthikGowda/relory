import { writeFile, mkdir } from 'node:fs/promises';
import { z } from 'zod';
import { toolSchemas } from '../apps/api/src/operations.js';
import {
  ticketThreadReadSchema,
  ticketThreadWriteSchema,
} from '../packages/application/src/ticket-threads.js';
import {
  reviewSchema,
  sourceCandidateSchema,
  sourcePathRemovalSchema,
} from '../packages/domain/src/index.js';

const paths: Record<string, unknown> = {};
for (const [name, schema] of Object.entries({ ...toolSchemas, review: reviewSchema })) {
  const route =
    name === 'review'
      ? '/v1/projects/{project}/records/{id}/review'
      : `/v1/projects/{project}/${name}`;
  paths[route] = {
    post: {
      operationId: name,
      security: [{ sessionToken: [] }],
      parameters: [
        { name: 'project', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ...(name === 'review'
          ? [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }]
          : []),
      ],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: z.toJSONSchema(schema, { io: 'input' }) } },
      },
      responses: {
        '200': {
          description: 'Authorized bounded result. See docs/API.md for operation semantics.',
        },
        '400': { description: 'Invalid input; values not echoed' },
        '401': { description: 'Missing, expired, revoked, or wrong-project credential' },
        '403': { description: 'Scope, role, host, or Origin denied' },
        '404': { description: 'Missing or unreadable record' },
        '409': { description: 'Version, idempotency, lease or cursor conflict' },
        '422': { description: 'Sensitive content or result/scan bound exceeded' },
        '429': { description: 'Rate limited' },
        '503': { description: 'Service unavailable; no success claimed' },
      },
    },
  };
}
for (const [route, operationId, summary, schema] of [
  [
    '/v1/ticket_threads',
    'readTicketThread',
    'Read a personal ticket inbox or thread',
    ticketThreadReadSchema,
  ],
  [
    '/v1/ticket_thread_update',
    'updateTicketThread',
    'Post a typed event or mark a revision seen',
    ticketThreadWriteSchema,
  ],
] as const) {
  paths[route] = {
    post: {
      operationId,
      summary,
      security: [{ organizationToken: [] }],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: z.toJSONSchema(schema, { io: 'input' }) } },
      },
      responses: {
        '200': {
          description: 'Authorized result. See docs/TICKET_THREADS.md for views and actions.',
        },
        '400': { description: 'Invalid input or unsupported combination of fields' },
        '401': { description: 'Missing, expired or revoked organization credential' },
        '403': { description: 'Credential scope, host or Origin denied' },
        '404': { description: 'Thread unavailable or action not permitted in this thread' },
        '409': { description: 'Revision or idempotency conflict' },
        '422': { description: 'Sensitive content or limit exceeded' },
        '429': { description: 'Rate limited' },
        '503': { description: 'Service unavailable' },
      },
    },
  };
}
paths['/integrations/gitlab/{source}'] = {
  post: {
    operationId: 'receiveGitLabPush',
    summary: 'Receive an authenticated, project-bound GitLab push notification',
    security: [],
    parameters: [
      { name: 'source', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
      {
        name: 'X-Gitlab-Event',
        in: 'header',
        required: true,
        schema: { type: 'string', const: 'Push Hook' },
      },
      {
        name: 'webhook-id',
        in: 'header',
        required: true,
        schema: { type: 'string', format: 'uuid' },
        description: 'Stable provider delivery ID used for replay deduplication.',
      },
      {
        name: 'webhook-timestamp',
        in: 'header',
        required: true,
        schema: { type: 'string', pattern: '^\\d{1,12}$' },
        description: 'Unix timestamp in seconds, checked against a five-minute replay window.',
      },
      {
        name: 'webhook-signature',
        in: 'header',
        required: true,
        schema: { type: 'string', maxLength: 4096 },
        description: 'GitLab v1 HMAC-SHA256 signature over message ID, timestamp and raw body.',
      },
    ],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['object_kind', 'after', 'ref', 'project'],
            properties: {
              object_kind: { type: 'string', const: 'push' },
              after: { type: 'string', pattern: '^([a-f0-9]{40}|[a-f0-9]{64})$' },
              ref: { type: 'string', minLength: 12, maxLength: 256, pattern: '^refs/heads/' },
              project: {
                type: 'object',
                required: ['path_with_namespace'],
                properties: {
                  path_with_namespace: { type: 'string', minLength: 1, maxLength: 200 },
                },
              },
            },
            additionalProperties: true,
          },
        },
      },
    },
    responses: {
      '202': { description: 'New delivery accepted and queued as SHA/ref metadata only.' },
      '200': { description: 'Previously accepted delivery; no duplicate queued.' },
      '400': { description: 'Malformed push event' },
      '401': {
        description: 'Unknown source, invalid signature, stale timestamp or mismatched project',
      },
      '413': { description: 'Webhook payload exceeds 128 KiB' },
      '429': { description: 'Rate limited' },
      '503': { description: 'Delivery was not accepted; retry with the same delivery ID.' },
    },
  },
};
paths['/v1/projects/{project}/source-candidates'] = {
  post: {
    operationId: 'proposeSourceCandidate',
    summary: 'Publish a worker-verified, scanned source contract under the project sharing policy',
    security: [{ sessionToken: [] }],
    parameters: [
      { name: 'project', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
    ],
    requestBody: {
      required: true,
      content: {
        'application/json': { schema: z.toJSONSchema(sourceCandidateSchema, { io: 'input' }) },
      },
    },
    responses: {
      '200': {
        description:
          'Scanned untrusted source contract created or versioned idempotently by source path. It is automatically accepted for explicit dependent projects only when centrally enabled.',
      },
      '401': { description: 'Missing, invalid, or wrong-project credential' },
      '403': { description: 'Publish scope or role denied' },
      '404': { description: 'Source is missing, disabled, or not registered to this project' },
      '409': { description: 'Idempotency conflict' },
      '422': { description: 'Sensitive or oversized content rejected' },
      '429': { description: 'Rate limited' },
    },
  },
};
paths['/v1/projects/{project}/source-path-removals'] = {
  post: {
    operationId: 'removeSourcePath',
    summary: 'Scrub deleted or renamed GitLab contract content and invalidate consumer caches',
    security: [{ sessionToken: [] }],
    parameters: [
      { name: 'project', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
    ],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: z.toJSONSchema(sourcePathRemovalSchema, { io: 'input' }),
        },
      },
    },
    responses: {
      '200': {
        description: 'Idempotent source-path removal result; no contract text is returned.',
      },
      '401': { description: 'Missing, invalid, or wrong-project credential' },
      '403': { description: 'Project-bound source-publisher capability required' },
      '404': { description: 'Source is missing, disabled, or not registered to this project' },
      '409': { description: 'Idempotency conflict' },
      '400': { description: 'Invalid source path' },
      '422': { description: 'Sensitive source path rejected' },
      '429': { description: 'Rate limited' },
    },
  },
};
await mkdir('contracts', { recursive: true });
await writeFile(
  'contracts/openapi.json',
  JSON.stringify(
    {
      openapi: '3.1.0',
      info: {
        title: 'Relory API',
        version: '0.1.0',
        description:
          'First implementation slice. Zod schemas are authoritative. Unknown inputs are rejected. Proposal updates require both record_id and expected_version.',
      },
      paths,
      components: {
        securitySchemes: {
          sessionToken: {
            type: 'http',
            scheme: 'bearer',
            description:
              'Operator-issued project-scoped expiring session credential; not an OAuth flow.',
          },
          organizationToken: {
            type: 'http',
            scheme: 'bearer',
            description: 'Named, revocable Relory organization credential.',
          },
        },
      },
    },
    null,
    2,
  ) + '\n',
);
