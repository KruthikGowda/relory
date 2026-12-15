import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { assertSafe } from '../../security/src/index.js';
import { releaseProviderConfigSchema } from './release-providers.js';
import { isVerifiedReleaseEvidence, type VerifiedReleaseEvidence } from './release-evidence.js';

// Only call with a result freshly returned by resolveReleaseEvidence. This
// produces an ordinary pending proposal and never requests reuse or acceptance.
export function releaseEvidenceProposal(evidence: VerifiedReleaseEvidence) {
  const content = JSON.stringify({
    type: 'release_evidence',
    issue: evidence.issue,
    commit: evidence.commit,
    release: evidence.release,
    merge: evidence.merge,
    deployment: evidence.deployment,
    limitation: 'Provider metadata verified at observation time. Deployment is historical.',
  });
  const digest = createHash('sha256')
    .update(evidence.project)
    .update('\0')
    .update(content)
    .digest('hex');
  return {
    idempotency_key: 'release_evidence_' + digest,
    kind: 'observation' as const,
    title: 'Verified release linkage ' + evidence.release.commitSha,
    content,
    declared_reference: { commit_sha: evidence.commit.sha },
    reusable: false,
    restricted: false,
  };
}

export async function publishReleaseEvidence(
  config: unknown,
  secrets: (name: string) => string | undefined,
  evidence: VerifiedReleaseEvidence,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  if (!isVerifiedReleaseEvidence(evidence)) return false;
  const parsed = releaseProviderConfigSchema.safeParse(config);
  if (!parsed.success) return false;
  const binding = parsed.data.projects.find((item) => item.project === evidence.project);
  if (!binding?.publish) return false;
  const token = secrets(binding.publish.credentialEnv);
  if (!token || !/^ctx_[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const proposal = releaseEvidenceProposal(evidence);
  const client = new Client({ name: 'relory-release-evidence', version: '1' });
  try {
    await assertSafe(proposal);
    const endpoint = new URL('/mcp/projects/' + evidence.project, binding.publish.origin);
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, {
        requestInit: { redirect: 'error', headers: { Authorization: 'Bearer ' + token } },
        fetch: async (url, init) => {
          if (new URL(url).href !== endpoint.href) throw new Error('Unexpected endpoint');
          return fetcher(url, { ...init, redirect: 'error' });
        },
      }),
      { timeout: 8000 },
    );
    const result = await client.callTool(
      { name: 'propose_context', arguments: proposal },
      undefined,
      { timeout: 8000 },
    );
    if (result.isError) return false;
    const content = z
      .array(z.object({ type: z.string(), text: z.string().optional() }))
      .safeParse(result.content);
    const text = content.success
      ? content.data.find((block) => block.type === 'text')?.text
      : undefined;
    if (!text) return false;
    const receipt = z
      .object({ status: z.literal('ok'), id: z.string(), state: z.literal('proposed') })
      .safeParse(JSON.parse(text));
    return receipt.success;
  } catch {
    return false;
  } finally {
    await client.close().catch(() => undefined);
  }
}
