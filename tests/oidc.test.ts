import { describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createServer } from 'node:http';
import {
  createAccessTokenVerifier,
  discoverAccessTokenVerifier,
} from '../packages/security/src/index.js';

describe('OIDC access-token verification', () => {
  it('requires a trusted issuer, exact MCP resource audience, expiry and permitted scopes', async () => {
    const issuer = 'https://identity.example/tenant';
    const resource = 'https://context.example/mcp/projects/0d89fc69-05ca-47c8-8c8f-559da10d644e';
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
    const verify = createAccessTokenVerifier(issuer, createLocalJWKSet({ keys: [jwk] }));
    const token = async (overrides: { issuer?: string; audience?: string; expiry?: number } = {}) =>
      new SignJWT({
        scope: 'context:read context:read_restricted context:publish context:admin',
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key', typ: 'at+jwt' })
        .setIssuer(overrides.issuer ?? issuer)
        .setAudience(overrides.audience ?? resource)
        .setSubject('provider|stable-subject')
        .setExpirationTime(overrides.expiry ?? Math.floor(Date.now() / 1000) + 300)
        .sign(privateKey);

    const claims = await verify(await token(), resource);
    expect(claims.issuer).toBe(issuer);
    expect(claims.subject).toBe('provider|stable-subject');
    expect(claims.scopes).toEqual(['context:read', 'context:publish']);
    await expect(
      verify(await token({ audience: 'https://other.example/api' }), resource),
    ).rejects.toThrow();
    await expect(
      verify(await token({ issuer: 'https://attacker.example' }), resource),
    ).rejects.toThrow();
    await expect(
      verify(await token({ expiry: Math.floor(Date.now() / 1000) - 10 }), resource),
    ).rejects.toThrow();
    await expect(
      verify(await token({ expiry: Math.floor(Date.now() / 1000) + 3700 }), resource),
    ).rejects.toThrow();
  });

  it('maps only exact Cognito resource-server-prefixed custom scopes', async () => {
    const issuer = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example';
    const resource = 'https://context.example/mcp/projects/0d89fc69-05ca-47c8-8c8f-559da10d644e';
    const scopePrefix = 'https://context.example/oauth';
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'cognito-key', alg: 'RS256', use: 'sig' };
    const verify = createAccessTokenVerifier(
      issuer,
      createLocalJWKSet({ keys: [jwk] }),
      scopePrefix,
    );
    const sign = (tokenUse: 'access' | 'id') =>
      new SignJWT({
        scope: `${scopePrefix}/context:read ${scopePrefix}/context:read_restricted ${scopePrefix}/context:publish ${scopePrefix}/context:admin https://other.example/context:review`,
        token_use: tokenUse,
        client_id: 'synthetic-cognito-app-client',
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'cognito-key', typ: 'JWT' })
        .setIssuer(issuer)
        .setAudience(resource)
        .setSubject('cognito-user-sub')
        .setExpirationTime('5m')
        .sign(privateKey);
    const token = await sign('access');

    expect((await verify(token, resource)).scopes).toEqual(['context:read', 'context:publish']);
    await expect(verify(token, 'https://context.example/mcp/projects/other')).rejects.toThrow();
    await expect(verify(await sign('id'), resource)).rejects.toThrow();
  });

  it('discovers the exact configured issuer and retrieves its JWKS without redirects', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'discovery-key', alg: 'RS256', use: 'sig' };
    const server = createServer((request, response) => {
      if (request.url === '/tenant/.well-known/openid-configuration') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/keys` }));
      } else if (request.url === '/tenant/keys') {
        response.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'public, max-age=60',
        });
        response.end(JSON.stringify({ keys: [jwk] }));
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server failed to bind');
    const issuer = `http://127.0.0.1:${address.port}/tenant`;
    const resource = 'https://context.example/mcp/projects/75a4a4fb-7543-4b81-8346-32be5a9ae7f8';
    try {
      const verify = await discoverAccessTokenVerifier(issuer);
      const token = await new SignJWT({ scope: 'context:read' })
        .setProtectedHeader({ alg: 'RS256', kid: 'discovery-key' })
        .setIssuer(issuer)
        .setAudience(resource)
        .setSubject('local-subject')
        .setExpirationTime('5m')
        .sign(privateKey);
      expect((await verify(token, resource)).subject).toBe('local-subject');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
