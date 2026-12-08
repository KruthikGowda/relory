import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const projectId = '123e4567-e89b-42d3-a456-426614174000';
const token = `ctx_${'a'.repeat(48)}`;
const hookPath = resolve('examples/hooks/pre-edit-context.mjs');

async function startServer(
  response: (request: { authorization: string | undefined; body: string }) => {
    status?: number;
    body: unknown;
  },
) {
  let captured: { authorization: string | undefined; body: string } | undefined;
  const server = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    captured = {
      authorization: request.headers.authorization,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    const result = response(captured);
    reply.writeHead(result.status ?? 200, { 'content-type': 'application/json' });
    reply.end(JSON.stringify(result.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind');
  return {
    server,
    get captured() {
      return captured;
    },
    url: `http://127.0.0.1:${address.port}/v1/projects/${projectId}/pre_edit_check`,
  };
}

async function runHook(event: unknown, cwd: string, url: string) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = spawn(process.execPath, [hookPath], {
      cwd,
      env: {
        ...process.env,
        CONTEXT_PRE_EDIT_URL: url,
        CONTEXT_SESSION_TOKEN: token,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('close', (code) => done({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(event));
  });
}

const ok = {
  status: 'ok',
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    additionalContext: 'One teammate is editing this area.',
  },
};

describe('path-only pre-edit hook adapter', () => {
  it('ships scoped Codex and Claude event matchers with environment-backed configuration', () => {
    const codex = JSON.parse(
      readFileSync(resolve('examples/hooks/codex-pre-edit-context.json'), 'utf8'),
    ) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };
    const claude = JSON.parse(
      readFileSync(resolve('examples/hooks/claude-pre-edit-context.json'), 'utf8'),
    ) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };
    expect(codex.hooks.PreToolUse[0]?.matcher).toBe('apply_patch');
    expect(claude.hooks.PreToolUse[0]?.matcher).toBe('Write|Edit');
    for (const configuration of [codex, claude]) {
      const command = configuration.hooks.PreToolUse[0]?.hooks[0]?.command ?? '';
      expect(command).toContain('$CONTEXT_PRE_EDIT_HOOK');
      expect(command).not.toContain(token);
    }
  });

  it('extracts Codex patch paths locally and sends no patch content', async () => {
    const service = await startServer(() => ({ body: ok }));
    try {
      const patch = 'sensitive diff payload sentinel';
      const result = await runHook(
        {
          cwd: '/workspace/project',
          tool_name: 'apply_patch',
          tool_input: {
            command: `*** Begin Patch\n*** Update File: src/client.ts\n+const x = 1;\n-${patch}\n*** End Patch`,
          },
        },
        process.cwd(),
        service.url,
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('One teammate');
      expect(service.captured?.authorization).toBe(`Bearer ${token}`);
      expect(JSON.parse(service.captured?.body ?? '{}')).toEqual({ paths: ['src/client.ts'] });
      expect(service.captured?.body).not.toContain(patch);
    } finally {
      service.server.close();
    }
  });

  it('maps Claude absolute paths relative to the project before sending', async () => {
    const service = await startServer(() => ({ body: ok }));
    try {
      const result = await runHook(
        {
          cwd: '/workspace/project',
          tool_name: 'Write',
          tool_input: { file_path: '/workspace/project/packages/ui/Button.tsx' },
        },
        process.cwd(),
        service.url,
      );
      expect(result.code).toBe(0);
      expect(JSON.parse(service.captured?.body ?? '{}')).toEqual({
        paths: ['packages/ui/Button.tsx'],
      });
    } finally {
      service.server.close();
    }
  });

  it('sends no request for paths outside the project and surfaces only a generic no-verdict notice', async () => {
    const service = await startServer(() => ({ body: ok }));
    try {
      const result = await runHook(
        {
          cwd: '/workspace/project',
          tool_name: 'Edit',
          tool_input: { file_path: '/workspace/private/key.txt' },
        },
        process.cwd(),
        service.url,
      );
      expect(result.code).toBe(0);
      expect(service.captured).toBeUndefined();
      expect(result.stdout).toContain('returned no verdict');
      expect(result.stdout).not.toContain('/workspace/private');
      expect(result.stderr).toBe('');
    } finally {
      service.server.close();
    }
  });

  it('reports service failures without echoing credentials or request content', async () => {
    const service = await startServer(() => ({ status: 503, body: { error: 'internal' } }));
    try {
      const result = await runHook(
        {
          cwd: '/workspace/project',
          tool_name: 'Write',
          tool_input: { file_path: '/workspace/project/a.ts' },
        },
        process.cwd(),
        service.url,
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('returned no verdict');
      expect(result.stdout).not.toContain(token);
      expect(result.stdout).not.toContain('internal');
      expect(result.stderr).toBe('');
    } finally {
      service.server.close();
    }
  });
});
