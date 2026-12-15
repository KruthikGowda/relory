import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream';
import { nativePackageAsset } from './native-package-path.js';
const dashboardAssets = new Set([
  '/setup',
  '/relory-setup.mjs',
  '/relory-runtime.mjs',
  '/relory-runtime-bundle.mjs',
  '/relory-runtime.json',
  '/admin/direct-compose',
  '/admin/direct-compose.js',
  '/',
  '/favicon.ico',
  '/favicon.svg',
  '/favicon-32.png',
  '/apple-touch-icon.png',
  '/relory-mark.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/site.webmanifest',
  '/plugins/marketplace.json',
  '/plugins/privacy.md',
]);
function loopbackOrigin(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error('Invalid gateway upstream');
  return url;
}
export function buildPublicGateway(
  publicMcpUrl: string,
  upstreamOrigin: string,
  dashboardOrigin?: string,
) {
  const publicUrl = new URL(publicMcpUrl),
    upstream = loopbackOrigin(upstreamOrigin);
  const dashboard = dashboardOrigin ? loopbackOrigin(dashboardOrigin) : undefined;
  if (
    publicUrl.protocol !== 'https:' ||
    publicUrl.pathname !== '/mcp' ||
    publicUrl.username ||
    publicUrl.password ||
    publicUrl.search ||
    publicUrl.hash
  )
    throw Error('Invalid gateway configuration');
  const send = (res: ServerResponse, status: number, code: string) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify({ code }));
  };
  return createServer(
    { requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 16384 },
    (req, res) => {
      if (
        req.headers.host !== publicUrl.host ||
        (req.headers.origin && req.headers.origin !== publicUrl.origin)
      ) {
        send(res, 403, 'FORBIDDEN');
        return;
      }
      const url = req.url ?? '';
      const mcp =
        (req.method === 'POST' &&
          ['/mcp', '/v1/context_hook', '/v1/ticket_threads', '/v1/ticket_thread_update'].includes(
            url,
          )) ||
        (req.method === 'GET' && ['/health/live', '/health/ready'].includes(url));
      // Exact admin routes and build assets only. Never proxy arbitrary paths/files.
      const [pathname, query, ...extra] = url.split('?');
      const asset =
        nativePackageAsset(url) ||
        (extra.length === 0 &&
          (query === undefined || /^v=[A-Za-z0-9._-]{1,64}$/.test(query)) &&
          (dashboardAssets.has(pathname!) ||
            /^\/plugins\/relory-\d+\.\d+\.\d+\.zip$/.test(pathname!) ||
            /^\/assets\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:js|css|woff2?|svg|png|jpe?g|webp)$/.test(
              pathname!,
            )));
      const adminRead =
        (req.method === 'GET' &&
          [
            '/admin/snapshot',
            '/admin/credentials',
            '/admin/access-requests',
            '/admin/workspace-reviews',
            '/admin/handoff-drafts',
            '/admin/handoff-access',
          ].includes(url)) ||
        (req.method === 'GET' &&
          /^\/admin\/exploration\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(url));
      const adminWrite =
        req.method === 'POST' &&
        ([
          '/admin/direct-compose/info',
          '/admin/direct-compose/send',
          '/admin/login',
          '/admin/logout',
          '/admin/credentials',
          '/admin/exploration/limits',
          '/admin/exploration/exception',
          '/admin/exploration/revoke',
          '/admin/enrollment',
          '/admin/access-requests',
          '/admin/workspace-reviews',
          '/admin/record',
          '/admin/handoff-drafts',
          '/admin/handoff-access',
          '/enrollment/redeem',
          '/enrollment/request',
          '/enrollment/claim',
        ].includes(url) ||
          /^\/admin\/credentials\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/revoke$/i.test(url));
      const consoleRoute =
        Boolean(dashboard) &&
        ((['GET', 'HEAD'].includes(req.method ?? '') && asset) || adminRead || adminWrite);
      if (!mcp && !consoleRoute) {
        send(res, 404, 'NOT_FOUND');
        return;
      }
      // Browser mutations need the actual same public Origin, even before login.
      if (consoleRoute && req.method === 'POST' && req.headers.origin !== publicUrl.origin) {
        send(res, 403, 'FORBIDDEN');
        return;
      }
      if (req.headers['content-encoding']) {
        send(res, 415, 'UNSUPPORTED_ENCODING');
        return;
      }
      // Long direct handoffs are capped by the organization MCP application at
      // 32,000 UTF-8 bytes; only that JSON transport gets escaping headroom.
      const limit =
        url === '/admin/direct-compose/send'
          ? 20000
          : consoleRoute
            ? 1024
            : url === '/mcp'
              ? 65536
              : 32768;
      if (Number(req.headers['content-length'] ?? 0) > limit) {
        send(res, 413, 'REQUEST_TOO_LARGE');
        return;
      }
      const destination = consoleRoute ? dashboard! : upstream;
      const headers: Record<string, string> = {
        host: consoleRoute ? publicUrl.host : upstream.host,
      };
      for (const name of [
        'content-type',
        'accept',
        'user-agent',
        ...(consoleRoute
          ? []
          : ['authorization', 'mcp-protocol-version', 'mcp-session-id', 'x-relory-harness']),
      ]) {
        const value = req.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }
      // A versioned capability hint is not identity or authorization. Do not
      // forward arbitrary values, caller-supplied ACLs or browser credentials.
      if (
        !consoleRoute &&
        ['1', '2', '3', '4'].includes(String(req.headers['x-relory-checkpoint']))
      )
        headers['x-relory-checkpoint'] = String(req.headers['x-relory-checkpoint']);
      if (
        !consoleRoute &&
        url === '/v1/context_hook' &&
        req.headers['x-relory-ticket-brief'] === '1'
      )
        headers['x-relory-ticket-brief'] = '1';
      if (!consoleRoute && req.headers['x-relory-capture'] === '1')
        headers['x-relory-capture'] = '1';
      if (!consoleRoute && req.headers['x-relory-tools'] === 'split')
        headers['x-relory-tools'] = 'split';
      if (consoleRoute) {
        if (req.headers.origin) headers.origin = req.headers.origin;
        const cookie = req.headers.cookie
          ?.split(';')
          .map((x) => x.trim())
          .find((x) => /^__Host-relory_admin=[A-Za-z0-9_-]{43}$/.test(x));
        if (cookie && !url.startsWith('/enrollment/')) headers.cookie = cookie;
      }
      // The fixed public Host identifies the configured HTTPS browser origin.
      // Forwarding headers are never trusted; MCP never receives browser cookies.
      const target = httpRequest(
        new URL(url, destination),
        { method: req.method, headers, timeout: 5000 },
        (response) => {
          if (res.destroyed) {
            response.destroy();
            return;
          }
          const output: Record<string, string | string[]> = {};
          const allowed = [
            'content-type',
            'cache-control',
            'x-content-type-options',
            'www-authenticate',
            'mcp-session-id',
            'mcp-protocol-version',
            'retry-after',
            ...(consoleRoute
              ? [
                  'set-cookie',
                  'content-security-policy',
                  'referrer-policy',
                  'x-frame-options',
                  'cross-origin-opener-policy',
                  'cross-origin-resource-policy',
                  'origin-agent-cluster',
                ]
              : []),
          ];
          for (const name of allowed) {
            const v = response.headers[name];
            if (v !== undefined) output[name] = v;
          }
          output['cache-control'] = 'no-store';
          output['strict-transport-security'] = 'max-age=31536000';
          // Only these immutable-by-digest public scripts contain no user data.
          // Preserve byte-for-byte identity for legacy clients without gzip.
          if (
            response.statusCode === 200 &&
            req.method === 'GET' &&
            ['/relory-runtime.mjs', '/relory-runtime-bundle.mjs'].includes(url)
          ) {
            output.vary = 'Accept-Encoding';
            if (
              req.headers['accept-encoding']
                ?.split(',')
                .some((value) => value.trim().toLowerCase() === 'gzip')
            ) {
              output['content-encoding'] = 'gzip';
              res.writeHead(200, output);
              pipeline(response, createGzip(), res, () => {});
              return;
            }
          }
          res.writeHead(response.statusCode ?? 503, output);
          response.pipe(res);
          response.on('error', () => res.destroy());
        },
      );
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          send(res, 413, 'REQUEST_TOO_LARGE');
          target.destroy();
          req.unpipe(target);
          req.resume();
        }
      });
      req.on('aborted', () => target.destroy());
      res.on('close', () => target.destroy());
      target.on('timeout', () => {
        send(res, 503, 'SERVICE_UNAVAILABLE');
        target.destroy();
      });
      target.on('error', () => send(res, 503, 'SERVICE_UNAVAILABLE'));
      req.pipe(target);
    },
  );
}
