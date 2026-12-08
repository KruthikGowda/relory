import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  approvedNativeEndpoints,
  storeNativeConnection,
  validateNativeConnection,
  type NativeConnection,
} from './native-connection.js';

export async function verifyNativeCredential(c: NativeConnection) {
  const response = await fetch(c.url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: {
      Authorization: `Bearer ${c.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'relory-native-setup', version: '0.1.0' },
      },
    }),
  });
  if (!response.ok || !response.body) throw Error('Credential rejected');
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 16384) {
      await response.body.cancel().catch(() => {});
      throw Error('Credential rejected');
    }
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value.result?.protocolVersion || value.error) throw Error('Credential rejected');
}
/** One-shot local setup only. No persistent bridge, model tool, telemetry or plaintext configuration. */
export async function createNativeSetup(
  approved: readonly string[],
  options: {
    verify?: (c: NativeConnection) => Promise<void>;
    store?: (c: NativeConnection) => Promise<void>;
    lifetimeMs?: number;
  } = {},
) {
  const capability = randomBytes(32).toString('base64url');
  let origin = '',
    busy = false,
    finished = false,
    attempts = 0;
  const server = createServer({ requestTimeout: 6000, headersTimeout: 3000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const nonce = randomBytes(16).toString('base64');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
    );
    const fail = (status: number) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end('{"ok":false}');
    };
    if (
      req.headers.host !== new URL(origin).host ||
      (req.headers.origin && req.headers.origin !== origin) ||
      req.headers['content-encoding']
    )
      return fail(403);
    if (req.method === 'GET' && req.url === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        `<!doctype html><meta charset="utf-8"><title>Relory setup</title><style nonce="${nonce}">body{font:16px system-ui;max-width:32rem;margin:10vh auto;padding:2rem}label,input,button{display:block;width:100%;box-sizing:border-box;margin:1rem 0}input,button{padding:.8rem}button{cursor:pointer}p{line-height:1.6}</style><h1>Connect Relory</h1><p>Enter your named teammate token. It stays in macOS Keychain. This form closes after setup.</p><form><label>MCP URL<input id="url" type="url" required></label><label>Token<input id="token" type="password" autocomplete="off" required></label><button>Connect securely</button></form><p id="status" role="status"></p><script nonce="${nonce}">const capability=location.hash.slice(1);history.replaceState(null,'','/');document.querySelector('#url').value=${JSON.stringify(approved[0]).replaceAll('<', '\\u003c')};document.querySelector('form').onsubmit=async e=>{e.preventDefault();const button=document.querySelector('button');button.disabled=true;try{const r=await fetch('/configure',{method:'POST',headers:{'Content-Type':'application/json','X-Relory-Setup':capability},body:JSON.stringify({url:document.querySelector('#url').value,token:document.querySelector('#token').value})});document.querySelector('#token').value='';if(!r.ok)throw Error();document.querySelector('#status').textContent='Connected. Restart your harness to activate Relory.';document.querySelector('form').remove()}catch{document.querySelector('#status').textContent='Could not connect. Check the URL, token, network and unlocked Keychain.';button.disabled=false}};</script>`,
      );
      return;
    }
    if (req.method !== 'POST' || req.url !== '/configure') return fail(404);
    const supplied = req.headers['x-relory-setup'];
    if (
      req.headers.origin !== origin ||
      typeof supplied !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(supplied) ||
      supplied.length !== capability.length ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(capability)) ||
      req.headers['content-type'] !== 'application/json'
    )
      return fail(403);
    if (finished || busy || ++attempts > 5) return fail(409);
    if (Number(req.headers['content-length'] ?? 0) > 2048) return fail(413);
    busy = true;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2048) throw Error();
        chunks.push(chunk);
      }
      const c = validateNativeConnection(JSON.parse(Buffer.concat(chunks).toString()), approved);
      await (options.verify ?? verifyNativeCredential)(c);
      await (options.store ?? ((c) => storeNativeConnection(c, approved)))(c);
      finished = true;
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
      server.close();
      server.closeIdleConnections();
    } catch {
      fail(400);
    } finally {
      busy = false;
    }
  });
  await new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', accept);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Setup unavailable');
  origin = `http://127.0.0.1:${address.port}`;
  const timer = setTimeout(() => {
    server.close();
    server.closeAllConnections();
  }, options.lifetimeMs ?? 300000);
  timer.unref();
  server.once('close', () => clearTimeout(timer));
  return { server, origin, capability };
}
export async function openNativeSetup() {
  if (process.platform !== 'darwin') throw Error('This pilot requires macOS Keychain');
  const setup = await createNativeSetup(await approvedNativeEndpoints());
  const child = spawn('/usr/bin/open', [`${setup.origin}/#${setup.capability}`], {
    stdio: 'ignore',
  });
  child.once('error', () => setup.server.close());
  return setup;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void openNativeSetup()
    .then(() =>
      process.stdout.write(
        'Relory setup opened in your browser. Enter the URL and token there; keep the token out of chat.\n',
      ),
    )
    .catch(() => {
      process.stderr.write('Relory setup unavailable. macOS Keychain and Node 22+ are required.\n');
      process.exitCode = 1;
    });
}
