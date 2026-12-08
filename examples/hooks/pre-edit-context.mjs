import { relative, resolve, sep, isAbsolute } from 'node:path';

const MAX_INPUT_BYTES = 1_048_576;
const MAX_RESPONSE_BYTES = 24_000;
const MAX_PATHS = 20;
const PRE_EDIT_TIMEOUT_MS = 2_500;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';

function emit(additionalContext) {
  globalThis.process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext },
    }),
  );
}

function degraded() {
  emit(
    'Shared context pre-edit check returned no verdict. Treat synchronization as unavailable and use the normal manual conflict check when the service is reachable.',
  );
}

async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of globalThis.process.stdin) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) throw new Error('Hook input exceeds limit');
    chunks.push(chunk);
  }
  return JSON.parse(globalThis.Buffer.concat(chunks).toString('utf8'));
}

function extractPaths(event) {
  const tool = event?.tool_name;
  const input = event?.tool_input;
  const rawPaths = [];
  if ((tool === 'Write' || tool === 'Edit') && typeof input?.file_path === 'string') {
    rawPaths.push(input.file_path);
  } else if (tool === 'apply_patch' && typeof input?.command === 'string') {
    for (const match of input.command.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm))
      if (match[1]) rawPaths.push(match[1].trim());
    for (const match of input.command.matchAll(/^\*\*\* Move to: (.+)$/gm))
      if (match[1]) rawPaths.push(match[1].trim());
  }
  if (rawPaths.length === 0 || rawPaths.length > MAX_PATHS) throw new Error('No bounded paths');
  if (typeof event.cwd !== 'string' || event.cwd.length === 0)
    throw new Error('Missing working directory');
  const root = resolve(event.cwd);
  const paths = [
    ...new Set(
      rawPaths.map((rawPath) => {
        if (!rawPath || rawPath.includes('\0')) throw new Error('Invalid file path');
        const absolute = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
        const projectRelative = relative(root, absolute);
        if (
          !projectRelative ||
          projectRelative === '..' ||
          projectRelative.startsWith(`..${sep}`) ||
          isAbsolute(projectRelative)
        )
          throw new Error('File path is outside the project');
        return projectRelative.split(sep).join('/');
      }),
    ),
  ];
  if (paths.length === 0 || paths.length > MAX_PATHS) throw new Error('No bounded paths');
  return paths;
}

function getEndpoint() {
  const raw = globalThis.process.env.CONTEXT_PRE_EDIT_URL;
  const token = globalThis.process.env.CONTEXT_SESSION_TOKEN;
  if (!raw || !token || token.length > 8192 || /[\s,]/.test(token) || hasControlCharacter(token))
    throw new Error('Hook endpoint or credential missing');
  const url = new globalThis.URL(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !new RegExp(`^/v1/projects/${UUID}/pre_edit_check$`).test(url.pathname) ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
  )
    throw new Error('Hook endpoint is invalid');
  return { url, token };
}

function hasControlCharacter(value) {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}

async function readResponse(response) {
  if (!response.body) throw new Error('Hook response body missing');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('Hook response exceeds limit');
      }
      chunks.push(globalThis.Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(
    new globalThis.TextDecoder('utf-8', { fatal: true }).decode(globalThis.Buffer.concat(chunks)),
  );
}

try {
  const event = await readInput();
  const paths = extractPaths(event);
  const { url, token } = getEndpoint();
  const response = await globalThis.fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: globalThis.AbortSignal.timeout(PRE_EDIT_TIMEOUT_MS),
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ paths }),
  });
  if (!response.ok) throw new Error('Hook request failed');
  const result = await readResponse(response);
  const hookOutput = result?.hookSpecificOutput;
  if (
    result?.status !== 'ok' ||
    hookOutput?.hookEventName !== 'PreToolUse' ||
    typeof hookOutput?.additionalContext !== 'string'
  )
    throw new Error('Hook response is invalid');
  emit(hookOutput.additionalContext);
} catch {
  degraded();
}
