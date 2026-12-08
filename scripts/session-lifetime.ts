/** Opaque user credentials: eight-hour default, explicit operator opt-in up to
 * thirty days. Source publishers remain short-lived; OIDC is unchanged.
 */
export const DEFAULT_USER_SESSION_TTL_SECONDS = 8 * 60 * 60;
export const MAX_USER_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const MAX_SOURCE_SESSION_TTL_SECONDS = 8 * 60 * 60;
export function validSessionLifetime(ttl: number, sourcePublisher = false): boolean {
  return (
    Number.isInteger(ttl) &&
    ttl >= 60 &&
    ttl <= (sourcePublisher ? MAX_SOURCE_SESSION_TTL_SECONDS : MAX_USER_SESSION_TTL_SECONDS)
  );
}
