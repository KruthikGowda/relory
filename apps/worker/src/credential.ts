import { z } from 'zod';
import { uuid } from '../../../packages/domain/src/index.js';
import { readPrivateFile } from '../../../packages/security/src/index.js';

export { readPrivateFile } from '../../../packages/security/src/index.js';

export async function readContextCredential(
  path: string,
  projectId: string,
): Promise<{ token: string; expiresAt: number }> {
  const raw = await readPrivateFile(path, 4096);
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new Error('Worker context credential file is invalid');
  }
  const credential = z
    .object({
      token: z.string().regex(/^ctx_[A-Za-z0-9_-]{43}$/),
      project_id: uuid,
      scopes: z.array(z.string()),
      source_publisher: z.literal(true),
      expires_at: z.iso.datetime(),
    })
    .safeParse(document);
  const scopes = new Set(credential.success ? credential.data.scopes : []);
  if (
    !credential.success ||
    credential.data.project_id !== projectId ||
    scopes.size !== 2 ||
    !scopes.has('context:read') ||
    !scopes.has('context:publish')
  )
    throw new Error('Worker context credential must be limited to this project');
  return {
    token: credential.data.token,
    expiresAt: new Date(credential.data.expires_at).getTime(),
  };
}
