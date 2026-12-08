import process from 'node:process';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

// Native Claude Code headersHelper only: this emits headers to the client, never context.
let file;
try {
  const path = resolve(process.argv[2] ?? '');
  const expected = process.env.CLAUDE_CODE_MCP_SERVER_URL;
  if (!expected || !process.argv[2]) throw new Error();
  const folder = await lstat(dirname(path));
  const info = await lstat(path);
  const owner = process.getuid?.();
  if (
    !folder.isDirectory() ||
    folder.isSymbolicLink() ||
    (folder.mode & 0o077) !== 0 ||
    folder.uid !== owner ||
    !info.isFile() ||
    info.isSymbolicLink() ||
    (info.mode & 0o077) !== 0 ||
    info.uid !== owner
  )
    throw new Error();
  file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const opened = await file.stat();
  if (
    !opened.isFile() ||
    opened.uid !== owner ||
    (opened.mode & 0o077) !== 0 ||
    opened.size < 1 ||
    opened.size > 8192
  )
    throw new Error();
  const bytes = Buffer.alloc(8193);
  const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
  if (bytesRead > 8192) throw new Error();
  const credential = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
  if (
    typeof credential.token !== 'string' ||
    !/^ctx_[A-Za-z0-9_-]{43}$/.test(credential.token) ||
    credential.mcp_url !== expected ||
    !Number.isFinite(Date.parse(credential.expires_at)) ||
    Date.parse(credential.expires_at) <= Date.now()
  )
    throw new Error();
  const url = new URL(expected);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (!(url.pathname === '/mcp' && credential.credential_type === 'organization') &&
      !/^\/mcp\/projects\/[0-9a-f-]{36}$/i.test(url.pathname)) ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  )
    throw new Error();
  const harness = process.argv[3];
  if (harness && !['claude', 'codex', 'pi', 'chatgpt', 'other'].includes(harness))
    throw new Error();
  process.stdout.write(
    JSON.stringify({
      Authorization: `Bearer ${credential.token}`,
      ...(['1', '2', '3', '4'].includes(process.env.RELORY_NATIVE_CHECKPOINT)
        ? { 'X-Relory-Checkpoint': process.env.RELORY_NATIVE_CHECKPOINT }
        : {}),
      ...(process.env.RELORY_NATIVE_CHECKPOINT === '4' ? { 'X-Relory-Capture': '1' } : {}),
      ...(harness ? { 'X-Relory-Harness': harness } : {}),
    }),
  );
} catch {
  process.stderr.write('Context credential unavailable, expired, or endpoint mismatch.\n');
  process.exitCode = 1;
} finally {
  await file?.close();
}
