import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { createEngine } from '@secretlint/node';
import { jsxEventPolicyValue } from './jsx-event-role.js';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import {
  AppError,
  scopes,
  contextHookSchema,
  type Principal,
  type Scope,
} from '../../domain/src/index.js';
export { assertPrivateDirectory, readPrivateFile } from './private-file.js';
import { assertContentPolicy } from './content-policy.js';
import { textRepresentations } from './text-representations.js';
import { signatureAssignmentView } from './signature-heading.js';
export { CONTENT_SAFETY_POLICY_VERSION } from './content-policy.js';

let secretScanner: ReturnType<typeof createEngine> | undefined;
function getSecretScanner() {
  return (secretScanner ??= createEngine({
    formatter: 'json',
    color: false,
    terminalLink: false,
    maskSecrets: true,
    configFileJSON: {
      rules: [
        {
          id: '@secretlint/secretlint-rule-preset-recommend',
          rules: [{ id: '@secretlint/secretlint-rule-filter-comments', disabled: true }],
        },
      ],
    },
  }));
}

// No plaintext credential or rejected payload is persisted, including hashes of rejected bodies.
export function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
export function newToken(): string {
  return `ctx_${randomBytes(32).toString('base64url')}`;
}
export type EncryptedSecret = Readonly<{ nonce: Buffer; ciphertext: Buffer; tag: Buffer }>;
export function parseSourceEncryptionKey(value: string): Buffer {
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value)
    throw new Error('Source secret encryption key must be canonical base64 for 32 bytes');
  return key;
}
export function parseRateLimitHmacKey(value: string): Buffer {
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value)
    throw new Error('Rate-limit HMAC key must be canonical base64 for 32 bytes');
  return key;
}
export function rateLimitDigest(value: string, key: Uint8Array): string {
  if (key.byteLength !== 32) throw new Error('Invalid rate-limit HMAC key');
  return createHmac('sha256', key).update(value).digest('hex');
}
export function encryptSourceSecret(secret: Uint8Array, key: Uint8Array): EncryptedSecret {
  if (key.byteLength !== 32) throw new Error('Invalid source secret encryption key');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return { nonce, ciphertext, tag: cipher.getAuthTag() };
}
export function decryptSourceSecret(encrypted: EncryptedSecret, key: Uint8Array): Buffer {
  if (key.byteLength !== 32 || encrypted.nonce.byteLength !== 12 || encrypted.tag.byteLength !== 16)
    throw new Error('Invalid encrypted source secret');
  const decipher = createDecipheriv('aes-256-gcm', key, encrypted.nonce);
  decipher.setAuthTag(encrypted.tag);
  return Buffer.concat([decipher.update(encrypted.ciphertext), decipher.final()]);
}
export function newGitLabSigningToken(): string {
  return `whsec_${randomBytes(32).toString('base64')}`;
}
export function parseGitLabSigningToken(value: string): Buffer {
  const encoded = value.startsWith('whsec_') ? value.slice(6) : '';
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded)
    throw new Error('Invalid GitLab signing token');
  return key;
}
export function verifyGitLabWebhookSignature(input: {
  signingKey: Uint8Array;
  messageId: string;
  timestamp: string;
  rawBody: Uint8Array;
  signatures: string;
  now?: number;
}): boolean {
  if (!/^\d{1,12}$/.test(input.timestamp)) return false;
  const timestampSeconds = Number(input.timestamp);
  if (
    !Number.isSafeInteger(timestampSeconds) ||
    Math.abs((input.now ?? Date.now()) - timestampSeconds * 1000) > 300_000
  )
    return false;
  const expected = Buffer.from(
    `v1,${createHmac('sha256', input.signingKey)
      .update(`${input.messageId}.${input.timestamp}.`)
      .update(input.rawBody)
      .digest('base64')}`,
  );
  return input.signatures.split(/\s+/).some((signature) => {
    const received = Buffer.from(signature);
    return received.length === expected.length && timingSafeEqual(expected, received);
  });
}
export function externalIdentityDigest(issuer: string, subject: string): string {
  return createHash('sha256').update(`${issuer}\0${subject}`).digest('hex');
}

export type VerifiedAccessToken = Readonly<{
  issuer: string;
  subject: string;
  expiresAt: Date;
  scopes: readonly Scope[];
}>;
export type AccessTokenVerifier = (token: string, resource: string) => Promise<VerifiedAccessToken>;
const oidcScopes = scopes.filter((scope) => scope !== 'context:read_restricted');

export function createAccessTokenVerifier(
  issuer: string,
  jwks: JWTVerifyGetKey,
  scopePrefix?: string,
): AccessTokenVerifier {
  return async (token, resource) => {
    const { payload, protectedHeader } = await jwtVerify(token, jwks, {
      issuer,
      audience: resource,
      algorithms: ['RS256', 'ES256', 'PS256', 'EdDSA'],
      requiredClaims: ['iss', 'sub', 'aud', 'exp'],
      clockTolerance: 5,
    });
    if (
      payload.iss !== issuer ||
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      payload.sub.length > 512 ||
      typeof payload.exp !== 'number' ||
      payload.exp > Math.floor(Date.now() / 1000) + 3600 ||
      (scopePrefix !== undefined && payload.token_use !== 'access') ||
      (payload.token_use !== undefined && payload.token_use !== 'access') ||
      protectedHeader.alg === 'none'
    ) {
      throw new Error('Invalid access token');
    }
    const rawScopes =
      typeof payload.scope === 'string'
        ? payload.scope.split(/\s+/).filter(Boolean)
        : Array.isArray(payload.scp) && payload.scp.every((value) => typeof value === 'string')
          ? payload.scp
          : [];
    const tokenScopes = new Set(rawScopes);
    return {
      issuer,
      subject: payload.sub,
      expiresAt: new Date(payload.exp * 1000),
      scopes: oidcScopes.filter((scope) =>
        tokenScopes.has(scopePrefix ? `${scopePrefix}/${scope}` : scope),
      ),
    };
  };
}

export async function discoverAccessTokenVerifier(
  issuer: string,
  scopePrefix?: string,
): Promise<AccessTokenVerifier> {
  const metadataUrl = new URL(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  const response = await fetch(metadataUrl, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error('OIDC discovery unavailable');
  const body = await response.text();
  if (Buffer.byteLength(body) > 65536) throw new Error('OIDC discovery response too large');
  const metadata: unknown = JSON.parse(body);
  if (!metadata || typeof metadata !== 'object') throw new Error('Invalid OIDC discovery');
  const document = metadata as { issuer?: unknown; jwks_uri?: unknown };
  if (document.issuer !== issuer || typeof document.jwks_uri !== 'string')
    throw new Error('OIDC issuer mismatch');
  const issuerUrl = new URL(issuer);
  const loopbackIssuer = ['localhost', '127.0.0.1', '[::1]'].includes(issuerUrl.hostname);
  const jwksUrl = new URL(document.jwks_uri);
  if (
    jwksUrl.username ||
    jwksUrl.password ||
    jwksUrl.search ||
    jwksUrl.hash ||
    (jwksUrl.protocol !== 'https:' &&
      !(loopbackIssuer && ['localhost', '127.0.0.1', '[::1]'].includes(jwksUrl.hostname)))
  )
    throw new Error('OIDC JWKS must use HTTPS');
  const jwks = createRemoteJWKSet(jwksUrl, {
    timeoutDuration: 5000,
    cooldownDuration: 30000,
    cacheMaxAge: 600000,
  });
  return createAccessTokenVerifier(issuer, jwks, scopePrefix);
}
export function canonicalHash(value: unknown): string {
  return tokenDigest(JSON.stringify(value));
}
export function requireScope(p: Principal, scope: Scope): void {
  if (!p.scopes.includes(scope)) throw new AppError('FORBIDDEN', 403);
}
const credentialAssignment =
  /(?:^|[^A-Za-z0-9])(?:[A-Za-z][A-Za-z0-9]*[_-]+)*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?access[_-]?key|account[_-]?key|signing[_-]?(?:key|secret)|signature|x-amz-signature|x-goog-signature|authorization|credential|creds|token)\s*["']?\s*[:=]\s*["']?[^\s"',;}]{6,}/i;
const foldedCredentialAssignment = new RegExp(
  credentialAssignment.source.replaceAll('\\b', ''),
  credentialAssignment.flags,
);
const detectors = [
  // Credentials generated by this platform must be recognized even when copied without labels.
  /\bctx_[A-Za-z0-9_-]{43}\b/,
  /\bwhsec_[A-Za-z0-9+/]{43}=/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\br8_[A-Za-z0-9]{20,}\b/,
  /\bfw_[A-Za-z0-9_-]{20,}\b/,
  /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/i,
  /\bnpm_[A-Za-z0-9]{30,}\b/,
  /\bhf_[A-Za-z0-9]{30,}\b/,
  /\bhv[bsrce]\.[A-Za-z0-9_-]{20,}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{15,}|xox[baprs]-[A-Za-z0-9-]{12,}|sk-[A-Za-z0-9_-]{20,})\b/,
  /https:\/\/hooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]+/i,
  /(?:[?&]|\b)sig(?:=|%3[dD])(?:[A-Za-z0-9+/_=-]|%[0-9A-Fa-f]{2}){16,}/i,
  /\bbearer\s+[A-Za-z0-9._~+/-]{20,}/i,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s:@/]+:[^\s@/]+@/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\bhttps?:\/\/[^\s/@]+:[^\s/@]+@/i,
];
const lineFoldDetectors = detectors.map(
  (pattern) => new RegExp(pattern.source.replaceAll('\\b', ''), pattern.flags),
);

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index--) {
    let value = Number(digits[index]);
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

function hasSensitivePersonalData(value: string): boolean {
  // Database and request UUIDs contain hyphen-separated hexadecimal groups;
  // do not misclassify their numeric runs as payment-card numbers.
  // Scan-only whitespace folding can attach prose to a UUID's last hex group.
  // Its fixed shape still identifies metadata; word boundaries would randomly
  // turn numeric UUID runs into apparent payment-card numbers after folding.
  const withoutUuids = value.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, ' ');
  const cards = withoutUuids.matchAll(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g);
  for (const card of cards) {
    const digits = card[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) return true;
  }
  return /\b(?:aadhaar|aadhar|uid(?:ai)?|pan|permanent account number|ssn|social security number)\b\s*(?:number|no\.?|id)?\s*[:#=-]\s*(?:[A-Z]{5}\d{4}[A-Z]|\d{3}-\d{2}-\d{4}|(?:\d[ -]?){11}\d)\b/i.test(
    withoutUuids,
  );
}

export function parseSensitiveTokenPrefixes(value: string | undefined): readonly string[] {
  if (!value) return [];
  const prefixes = value.split(',');
  if (
    prefixes.length > 32 ||
    prefixes.some(
      (prefix) =>
        prefix.length < 4 ||
        prefix.length > 48 ||
        !/^[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*[_-]$/.test(prefix),
    ) ||
    new Set(prefixes).size !== prefixes.length
  )
    throw new Error('ORG_SECRET_PREFIXES must contain up to 32 unique token prefixes');
  return prefixes;
}

export async function assertSafe(
  value: unknown,
  sensitiveTokenPrefixes = parseSensitiveTokenPrefixes(process.env.ORG_SECRET_PREFIXES),
): Promise<void> {
  sensitiveTokenPrefixes = parseSensitiveTokenPrefixes(sensitiveTokenPrefixes.join(','));
  const {
    all: representations,
    folded: lineFoldedStrings,
    controlText,
  } = textRepresentations(value);
  let assignmentView: unknown;
  try {
    assignmentView = await signatureAssignmentView(value);
  } catch {
    throw new AppError('SENSITIVE_SCAN_UNAVAILABLE', 503);
  }
  const assignmentForms =
    assignmentView === value
      ? { all: representations, folded: lineFoldedStrings }
      : textRepresentations(assignmentView);
  const organizationDetectors = sensitiveTokenPrefixes.map(
    (prefix) => new RegExp(`(?:^|[^A-Za-z0-9])${prefix}[A-Za-z0-9_+./=-]{12,}(?=$|[^A-Za-z0-9])`),
  );
  if (
    [...representations].some((candidate) =>
      [...detectors, ...organizationDetectors].some((pattern) => pattern.test(candidate)),
    ) ||
    [...lineFoldedStrings].some((candidate) =>
      [...lineFoldDetectors, ...organizationDetectors].some((pattern) => pattern.test(candidate)),
    ) ||
    [...representations, ...lineFoldedStrings].some(hasSensitivePersonalData) ||
    [...assignmentForms.all].some((candidate) => credentialAssignment.test(candidate)) ||
    [...assignmentForms.folded].some((candidate) => foldedCredentialAssignment.test(candidate))
  )
    throw new AppError('SENSITIVE_CONTENT_DETECTED', 422);
  let eventForms: Iterable<string> | undefined;
  try {
    const view = jsxEventPolicyValue(value);
    if (view !== undefined) eventForms = textRepresentations(view).all;
  } catch {
    throw new AppError('SENSITIVE_SCAN_UNAVAILABLE', 503);
  }
  assertContentPolicy(representations, controlText, eventForms);
  try {
    const scanner = await getSecretScanner();
    const result = await scanner.executeOnContent({
      content: [...representations].join('\n'),
      filePath: 'context.json',
    });
    if (!result.ok) throw new AppError('SENSITIVE_CONTENT_DETECTED', 422);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('SENSITIVE_SCAN_UNAVAILABLE', 503);
  }
}

/** The strict task nonce is opaque hexadecimal, not encoded prose. Preserve all
 * its digits in scan-only groups so Base64 decoding cannot manufacture controls.
 * Free-text fields retain the complete ordinary scan; the server still checks
 * the original nonce against the authenticated task before acknowledging it.
 */
export async function assertSafeContextHook(value: unknown): Promise<void> {
  const input = contextHookSchema.parse(value);
  await assertSafe({
    ...input,
    ...(input.review_id ? { review_id: input.review_id.match(/.{4}/g)!.join('.') } : {}),
    ...(input.checkpoint
      ? {
          checkpoint: {
            ...input.checkpoint,
            ...(input.checkpoint.source_hash
              ? { source_hash: input.checkpoint.source_hash.match(/.{4}/g)!.join('.') }
              : {}),
            ...(input.checkpoint.selection_hash
              ? { selection_hash: input.checkpoint.selection_hash.match(/.{4}/g)!.join('.') }
              : {}),
            review_id: input.checkpoint.review_id.match(/.{4}/g)!.join('.'),
          },
        }
      : {}),
  });
}
export function normalizePaths(values: string[]): string[] {
  const paths = values.map((value) => value.replaceAll('\\', '/').replace(/\/$/, ''));
  for (const path of paths) {
    if (
      !path ||
      path.startsWith('/') ||
      path.includes('\0') ||
      path.split('/').some((x) => x === '..' || x === '.') ||
      [...path].some((character) => '*?{}[]:'.includes(character)) ||
      /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]*\.(?:pem|key))$/i.test(path)
    ) {
      throw new AppError('INVALID_PATH', 400);
    }
  }
  return [...new Set(paths)].sort();
}
export function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
