import { z } from 'zod';
import {
  parseSensitiveTokenPrefixes,
  parseRateLimitHmacKey,
  parseSourceEncryptionKey,
  readPrivateFile,
} from '../../../packages/security/src/index.js';

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    PUBLIC_URL: z.url(),
    RELORY_DIRECT_COMPOSE_ORIGIN: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.url().optional(),
    ),
    DATABASE_URL: z.string().min(1).optional(),
    DATABASE_URL_FILE: z.string().min(1).optional(),
    RATE_LIMIT_HMAC_KEY_FILE: z.string().min(1).optional(),
    SOURCE_SECRET_ENCRYPTION_KEY: z.string().optional(),
    SOURCE_SECRET_ENCRYPTION_KEY_FILE: z.string().min(1).optional(),
    ORG_SECRET_PREFIXES: z.string().default(''),
    DB_TLS: z.enum(['true', 'false']).default('false'),
    DB_CA_FILE: z.string().optional(),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
    ALLOWED_ORIGINS: z.string().default(''),
    TRUSTED_PROXY_ADDRESSES: z.string().default(''),
    RATE_LIMIT_IP_PER_MINUTE: z.coerce.number().int().min(1).max(100000).default(1200),
    RATE_LIMIT_SESSION_PER_MINUTE: z.coerce.number().int().min(1).max(100000).default(300),
    OIDC_ISSUER: z.url().optional(),
    OIDC_SCOPE_PREFIX: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/)
      .refine((prefix) => !prefix.endsWith('/'))
      .optional(),
  })
  .refine(
    (config) =>
      Boolean(config.DATABASE_URL) !== Boolean(config.DATABASE_URL_FILE) &&
      (config.NODE_ENV !== 'production' || Boolean(config.RATE_LIMIT_HMAC_KEY_FILE)) &&
      !(config.SOURCE_SECRET_ENCRYPTION_KEY && config.SOURCE_SECRET_ENCRYPTION_KEY_FILE) &&
      (!config.OIDC_SCOPE_PREFIX || Boolean(config.OIDC_ISSUER)) &&
      (config.NODE_ENV !== 'production' || config.TRUSTED_PROXY_ADDRESSES.trim().length > 0) &&
      (config.NODE_ENV !== 'production' || Boolean(config.DATABASE_URL_FILE)) &&
      (config.NODE_ENV !== 'production' || !config.SOURCE_SECRET_ENCRYPTION_KEY),
    'Configure one database URL source, use a private URL file in production, and choose one source-key source',
  );

type ResolvedConfig = Omit<
  z.infer<typeof schema>,
  'DATABASE_URL' | 'SOURCE_SECRET_ENCRYPTION_KEY'
> & {
  DATABASE_URL: string;
  SOURCE_SECRET_ENCRYPTION_KEY?: string | undefined;
  RATE_LIMIT_HMAC_KEY?: string | undefined;
};

function buildConfig(c: ResolvedConfig) {
  if (!c.DATABASE_URL) throw new Error('Database URL must be resolved from its private file');
  if (c.NODE_ENV === 'production' && !c.DATABASE_URL_FILE)
    throw new Error('Production database URL must come from a private file');
  const url = new URL(c.PUBLIC_URL);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !['http:', 'https:'].includes(url.protocol)
  )
    throw new Error('PUBLIC_URL must be an HTTP origin');
  if (c.NODE_ENV === 'production' && (url.protocol !== 'https:' || c.DB_TLS !== 'true'))
    throw new Error('Production requires HTTPS and verified database TLS');
  if (
    c.NODE_ENV !== 'production' &&
    url.protocol === 'http:' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  )
    throw new Error('Development HTTP must be loopback only');
  const origins = c.ALLOWED_ORIGINS.split(',').filter(Boolean);
  const trustedProxyAddresses = c.TRUSTED_PROXY_ADDRESSES.split(',')
    .map((address) => address.trim())
    .filter(Boolean);
  if (
    c.TRUSTED_PROXY_ADDRESSES &&
    (trustedProxyAddresses.join(',') !== c.TRUSTED_PROXY_ADDRESSES ||
      trustedProxyAddresses.length !== c.TRUSTED_PROXY_ADDRESSES.split(',').length)
  )
    throw new Error('Trusted proxy addresses must be a comma-separated list without empty entries');
  const sensitiveTokenPrefixes = parseSensitiveTokenPrefixes(c.ORG_SECRET_PREFIXES);
  const sourceSecretEncryptionKey = c.SOURCE_SECRET_ENCRYPTION_KEY
    ? parseSourceEncryptionKey(c.SOURCE_SECRET_ENCRYPTION_KEY)
    : undefined;
  const rateLimitHmacKey = c.RATE_LIMIT_HMAC_KEY
    ? parseRateLimitHmacKey(c.RATE_LIMIT_HMAC_KEY)
    : undefined;
  for (const origin of origins) {
    const parsedOrigin = new URL(origin);
    if (
      parsedOrigin.origin !== origin ||
      !['http:', 'https:'].includes(parsedOrigin.protocol) ||
      (c.NODE_ENV === 'production' && parsedOrigin.protocol !== 'https:')
    )
      throw new Error('Allowed origins must be exact HTTP(S) origins and HTTPS in production');
  }
  if (c.OIDC_ISSUER) {
    const issuer = new URL(c.OIDC_ISSUER);
    if (
      issuer.username ||
      issuer.password ||
      issuer.search ||
      issuer.hash ||
      (issuer.protocol !== 'https:' &&
        (c.NODE_ENV === 'production' ||
          !['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname)))
    )
      throw new Error(
        'OIDC_ISSUER must be an HTTPS issuer (loopback HTTP is allowed in development)',
      );
  }
  return {
    ...c,
    allowedOrigins: origins,
    trustedProxyAddresses,
    publicUrl: url,
    sourceSecretEncryptionKey,
    rateLimitHmacKey,
    sensitiveTokenPrefixes,
    rateLimit: c.RATE_LIMIT_IP_PER_MINUTE,
    sessionRateLimit: c.RATE_LIMIT_SESSION_PER_MINUTE,
    dbPoolMax: c.DB_POOL_MAX,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = schema.safeParse(env);
  if (!result.success)
    throw new Error('Invalid configuration; check required environment variable names');
  return buildConfig(result.data as ResolvedConfig);
}

export async function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = schema.safeParse(env);
  if (!result.success)
    throw new Error('Invalid configuration; check required environment variable names');
  const c = result.data;
  const readLine = async (path: string, maxBytes: number) =>
    new TextDecoder('utf-8', { fatal: true })
      .decode(await readPrivateFile(path, maxBytes))
      .replace(/\r?\n$/, '');
  const databaseUrl = c.DATABASE_URL ?? (await readLine(c.DATABASE_URL_FILE!, 8192));
  const sourceKey =
    c.SOURCE_SECRET_ENCRYPTION_KEY ??
    (c.SOURCE_SECRET_ENCRYPTION_KEY_FILE
      ? await readLine(c.SOURCE_SECRET_ENCRYPTION_KEY_FILE, 128)
      : undefined);
  const rateLimitHmacKey = c.RATE_LIMIT_HMAC_KEY_FILE
    ? await readLine(c.RATE_LIMIT_HMAC_KEY_FILE, 128)
    : undefined;
  const resolved: ResolvedConfig = {
    ...c,
    DATABASE_URL: databaseUrl,
    ...(rateLimitHmacKey !== undefined ? { RATE_LIMIT_HMAC_KEY: rateLimitHmacKey } : {}),
  };
  if (sourceKey !== undefined) resolved.SOURCE_SECRET_ENCRYPTION_KEY = sourceKey;
  return buildConfig(resolved);
}
