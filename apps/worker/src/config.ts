import { z } from 'zod';
import { uuid } from '../../../packages/domain/src/index.js';
import { readPrivateFile } from './credential.js';

export const workerSettingsSchema = z
  .object({
    WORKER_DATABASE_URL: z.string().url().optional(),
    WORKER_DATABASE_URL_FILE: z.string().min(1).optional(),
    WORKER_PROJECT_ID: uuid,
    GITLAB_API_URL: z.string().url(),
    CONTEXT_API_URL: z.string().url(),
    WORKER_CONTEXT_CREDENTIAL_FILE: z.string().min(1),
    PROVIDER_CREDENTIAL_KEY_FILE: z.string().min(1),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
    ORG_SECRET_PREFIXES: z.string().default(''),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DB_TLS: z.enum(['true', 'false']).default('false'),
    DB_CA_FILE: z.string().optional(),
  })
  .refine(
    (settings) =>
      Boolean(settings.WORKER_DATABASE_URL) !== Boolean(settings.WORKER_DATABASE_URL_FILE) &&
      (settings.NODE_ENV !== 'production' ||
        (Boolean(settings.WORKER_DATABASE_URL_FILE) && settings.DB_TLS === 'true')),
    'Configure one worker database URL source, use a private URL file, and enable database TLS in production',
  );

export type WorkerSettings = z.infer<typeof workerSettingsSchema> & {
  WORKER_DATABASE_URL: string;
};

function validateEndpoint(value: string, label: string, production: boolean): void {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback && !production))
  )
    throw new Error(
      `${label} must use HTTPS without embedded credentials; loopback HTTP is development-only`,
    );
}

export async function loadWorkerSettings(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorkerSettings> {
  const configured = workerSettingsSchema.parse(env);
  validateEndpoint(
    configured.GITLAB_API_URL,
    'GitLab API URL',
    configured.NODE_ENV === 'production',
  );
  validateEndpoint(
    configured.CONTEXT_API_URL,
    'Context API URL',
    configured.NODE_ENV === 'production',
  );
  const workerDatabaseUrl = configured.WORKER_DATABASE_URL
    ? configured.WORKER_DATABASE_URL
    : z
        .string()
        .url()
        .parse(
          new TextDecoder('utf-8', { fatal: true })
            .decode(await readPrivateFile(configured.WORKER_DATABASE_URL_FILE!, 8192))
            .replace(/\r?\n$/, ''),
        );
  return { ...configured, WORKER_DATABASE_URL: workerDatabaseUrl };
}
