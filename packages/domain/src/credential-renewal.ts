import { createHmac } from 'node:crypto';

// A renewal request carries only a random nonce. Deriving the successor with
// the current bearer avoids accepting a caller-chosen token and lets a device
// stage the replacement securely before the server revokes its predecessor.
export function deriveCredentialSuccessor(current: string, nonce: string) {
  return `ctx_${createHmac('sha256', current)
    .update('relory-organization-credential-renewal-v1:')
    .update(nonce)
    .digest('base64url')}`;
}
