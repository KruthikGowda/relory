import { randomBytes, randomUUID } from 'node:crypto';
import { deriveCredentialSuccessor } from '../packages/domain/src/credential-renewal.js';
import { expect, test } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { fixture } from './helpers.js';

test('renewal requires opt-in and a live bearer, preserves scopes, and rotates exactly once', async () => {
  const f = await fixture();
  const host = '127.0.0.1:3181';
  const app = await buildApp({ db: f.db, publicUrl: `http://${host}`, rateLimit: 1000 });
  const scopes = ['context:read', 'work:write'];
  const first = { id: randomUUID(), token: newToken() };
  const second = { id: randomUUID(), token: newToken() };
  const nonce = randomBytes(32).toString('hex');
  const otherNonce = randomBytes(32).toString('hex');
  const next = deriveCredentialSuccessor(first.token, nonce);
  const competing = deriveCredentialSuccessor(first.token, otherNonce);
  const renew = (bearer: string, requestedNonce = nonce) =>
    app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host, authorization: `Bearer ${bearer}` },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'relory/renew_connection',
        params: { nonce: requestedNonce },
      },
    });
  try {
    await f.owner.query(
      "INSERT INTO app.organization_memberships VALUES($1,$2,'contributor',false,false)",
      [f.org, f.subject],
    );
    for (const item of [first, second]) {
      await f.owner.query(
        `INSERT INTO app.organization_credentials
         (id,organization_id,subject_id,scopes,token_hash,created_at,expires_at)
         VALUES($1,$2,$3,$4,$5,clock_timestamp()-interval '28 days',
          clock_timestamp()+interval '2 days')`,
        [item.id, f.org, f.subject, scopes, tokenDigest(item.token)],
      );
    }
    const denied = await renew(first.token);
    expect(denied.json().result.state).toBe('unavailable');
    expect((await renew(newToken())).statusCode).toBe(401);
    const grant = (
      await f.owner.query(
        `UPDATE app.organization_credentials SET renew_until=clock_timestamp()+interval '12 days'
          WHERE id=$1 RETURNING renew_until`,
        [first.id],
      )
    ).rows[0]!.renew_until;
    const malformed = await renew(first.token, 'do not reflect this input');
    expect(malformed.json().error.code).toBe(-32602);
    expect(malformed.body).not.toContain('do not reflect this input');
    const responses = await Promise.all([renew(first.token), renew(first.token, otherNonce)]);
    const renewed = responses.filter(
      (r) => r.statusCode === 200 && r.json().result?.state === 'renewed',
    );
    expect(renewed).toHaveLength(1);
    const winner = renewed[0] === responses[0] ? next : competing;
    const loser = winner === next ? competing : next;
    expect((await renew(first.token)).statusCode).toBe(401);
    expect((await renew(loser)).statusCode).toBe(401);
    expect((await renew(second.token)).json().result.state).toBe('unavailable');
    const replacement = (
      await f.owner.query(
        'SELECT id,organization_id,subject_id,scopes,expires_at,renew_until FROM app.organization_credentials WHERE token_hash=$1',
        [tokenDigest(winner)],
      )
    ).rows[0]!;
    expect(replacement.organization_id).toBe(f.org);
    expect(replacement.subject_id).toBe(f.subject);
    expect(replacement.scopes).toEqual(scopes);
    expect(replacement.expires_at).toEqual(grant);
    expect(replacement.renew_until).toEqual(grant);
    expect((await renew(winner)).json().result.state).toBe('unavailable');
    await f.owner.query('UPDATE app.organization_credentials SET revoked_at=now() WHERE id=$1', [
      replacement.id,
    ]);
    expect((await renew(winner)).statusCode).toBe(401);
  } finally {
    await app.close();
    await f.db.close();
  }
});
