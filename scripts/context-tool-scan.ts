import { assertSafe } from '../packages/security/src/index.js';

/** A matching native working directory is transient routing metadata, not content.
 * Never exempt arbitrary paths supplied by the model or any publication fields. */
export async function scanContextToolInput(input: unknown, nativeCwd?: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw Error('Invalid context tool input');
  const { workspace, ...content } = input as Record<string, unknown>;
  if (workspace !== undefined) {
    if (typeof nativeCwd !== 'string' || workspace !== nativeCwd)
      throw Error('Workspace hint does not match the native working directory');
  }
  await assertSafe(content);
}
