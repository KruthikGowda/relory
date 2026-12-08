import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, chmod, symlink, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';

test('native header helper fails closed on endpoint, expiry, permissions and symlinks without printing secrets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-auth-test-'));
  await chmod(dir, 0o700);
  const token = `ctx_${'a'.repeat(43)}`;
  const url = 'http://127.0.0.1:3000/mcp/projects/11111111-1111-4111-8111-111111111111';
  const credential = {
    token,
    mcp_url: url,
    expires_at: new Date(Date.now() + 60000).toISOString(),
  };
  const path = join(dir, 'credential.json');
  const run = (file = path, endpoint = url) =>
    spawnSync(process.execPath, [resolve('scripts/claude-auth-headers.mjs'), file], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CODE_MCP_SERVER_URL: endpoint },
    });
  try {
    await writeFile(path, JSON.stringify(credential), { mode: 0o600 });
    const allowed = run();
    expect(allowed.status).toBe(0);
    expect(JSON.parse(allowed.stdout)).toEqual({ Authorization: `Bearer ${token}` });
    expect(allowed.stderr).toBe('');
    const denied = () => {
      const x = run();
      expect(x.status).toBe(1);
      expect(x.stdout).toBe('');
      expect(x.stderr).not.toContain(token);
    };
    const mismatch = run(path, url.replace(':3000', ':3001'));
    expect(mismatch.status).toBe(1);
    expect(mismatch.stdout).toBe('');
    await chmod(path, 0o644);
    denied();
    await chmod(path, 0o600);
    await writeFile(path, JSON.stringify({ ...credential, expires_at: '2000-01-01T00:00:00Z' }));
    denied();
    await writeFile(path, JSON.stringify(credential));
    await symlink(path, join(dir, 'link.json'));
    expect(run(join(dir, 'link.json')).status).toBe(1);
    await chmod(dir, 0o755);
    denied();
  } finally {
    await chmod(dir, 0o700);
    await rm(dir, { recursive: true, force: true });
  }
});
