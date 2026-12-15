import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { proposalInputSchema, uuid } from '../packages/domain/src/index.js';
import { assertSafe, normalizePaths, readPrivateFile } from '../packages/security/src/index.js';
import {
  extractFieldEvidence,
  type FieldEvidence,
  type FieldEvidenceRequest,
} from './local-field-evidence.js';

/** Build a project-only proposal from bounded, commit-specific evidence. */
export async function fieldEvidenceProposal(
  request: FieldEvidenceRequest,
  evidence: FieldEvidence,
  project: string,
) {
  uuid.parse(project);
  if (
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(evidence.commit) ||
    evidence.coverage.complete !== false
  )
    throw Error('Invalid field evidence');
  const witnesses = evidence.witnesses.slice(0, 32);
  const gaps = evidence.coverage.gaps.slice(0, 8);
  const paths = [
    ...new Set([request.field.file, request.hook.file, ...witnesses.map((w) => w.file)]),
  ].slice(0, 20);
  normalizePaths(paths);
  const content = [
    'Unverified local field-reference observation. Proposed for review within this project.',
    'Committed snapshot: ' + evidence.commit + '. Working-tree changes are excluded.',
    'Field: ' + request.field.owner + '.' + request.field.name + ' in ' + request.field.file,
    'Hook: ' + request.hook.name + ' in ' + request.hook.file,
    'Coverage is partial. Only checker-resolved direct references and calls are reported.',
    'Files examined: ' +
      evidence.coverage.filesExamined +
      ', outside scope: ' +
      evidence.coverage.filesOutsideScope +
      ', unavailable: ' +
      evidence.coverage.unavailableFiles +
      '.',
    'Witnesses:',
    ...witnesses.map((w) => '- ' + w.kind + ' ' + w.symbol + ' at ' + w.file + ':' + w.line),
    'Coverage gaps:',
    ...gaps.map((g) => '- ' + g.reason + ' at ' + g.file + ':' + g.line),
    'Additional omitted witnesses: ' +
      (evidence.coverage.omittedWitnesses + evidence.witnesses.length - witnesses.length) +
      ', additional omitted gaps: ' +
      (evidence.coverage.omittedGaps + evidence.coverage.gaps.length - gaps.length) +
      '.',
    'Aliases, reflection, generated code, external types and runtime behavior may escape analysis.',
  ].join('\n');
  const title = ('Field references for ' + request.field.owner + '.' + request.field.name).slice(
    0,
    160,
  );
  const digest = createHash('sha256')
    .update(JSON.stringify({ project, title, content, paths }))
    .digest('hex');
  const proposal = proposalInputSchema.parse({
    idempotency_key: 'field_evidence_v1_' + digest,
    kind: 'observation',
    title,
    content,
    paths,
    reusable: false,
    restricted: false,
    declared_reference: { commit_sha: evidence.commit },
  });
  await assertSafe(proposal);
  return proposal;
}

const credentialSchema = z.object({
  token: z.string().regex(/^ctx_[A-Za-z0-9_-]{43}$/),
  mcp_url: z.url(),
});

/** Publish only through the existing authenticated proposal operation. */
export async function publishFieldProposal(
  credentialFile: string,
  project: string,
  proposal: Awaited<ReturnType<typeof fieldEvidenceProposal>>,
) {
  uuid.parse(project);
  const [file, parent] = await Promise.all([
    lstat(credentialFile),
    lstat(dirname(resolve(credentialFile))),
  ]);
  if (file.uid !== process.getuid?.() || parent.uid !== process.getuid?.())
    throw Error('Invalid credential owner');
  const credential = credentialSchema.parse(
    JSON.parse((await readPrivateFile(credentialFile, 8192)).toString('utf8')),
  );
  return publishFieldProposalForConnection(
    { url: credential.mcp_url, token: credential.token },
    project,
    proposal,
  );
}

/** Use the already authenticated native connection without persisting its token. */
export async function publishFieldProposalForConnection(
  connection: { url: string; token: string },
  project: string,
  proposal: Awaited<ReturnType<typeof fieldEvidenceProposal>>,
) {
  uuid.parse(project);
  credentialSchema.shape.token.parse(connection.token);
  const endpoint = new URL(connection.url);
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.pathname !== '/mcp' ||
    (endpoint.protocol !== 'https:' &&
      !(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1'))
  )
    throw Error('Invalid endpoint');
  const checked = proposalInputSchema.parse(proposal);
  if (
    checked.reusable ||
    checked.restricted ||
    checked.kind !== 'observation' ||
    checked.record_id ||
    checked.supersedes_record_id
  )
    throw Error('Invalid proposal');
  await assertSafe(checked);
  const client = new Client({ name: 'relory-field-evidence', version: '1.0.0' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, {
        requestInit: {
          redirect: 'error',
          headers: { Authorization: 'Bearer ' + connection.token },
        },
      }),
      { timeout: 6000 },
    );
    const result = await client.callTool(
      { name: 'propose_context', arguments: { project, ...checked } },
      undefined,
      { timeout: 6000 },
    );
    const part = Array.isArray(result.content) ? result.content[0] : undefined;
    if (result.isError || part?.type !== 'text') throw Error('Publication unconfirmed');
    return z
      .object({ id: uuid, version: z.number().int().positive(), state: z.literal('proposed') })
      .parse(JSON.parse(part.text));
  } finally {
    await client.close();
  }
}

async function main(args: string[]) {
  const publish = args.at(-1) === '--publish';
  if (publish) args = args.slice(0, -1);
  const [configFile, project, credentialFile, ...extra] = args;
  if (!configFile || !project || extra.length || (publish && !credentialFile))
    throw Error('Invalid arguments');
  const parsed = z
    .strictObject({
      root: z.string().min(1),
      revision: z.string().min(1),
      field: z.strictObject({ file: z.string(), owner: z.string(), name: z.string() }),
      hook: z.strictObject({ file: z.string(), name: z.string() }),
      prefixes: z.array(z.string()).optional(),
      modulePaths: z.record(z.string(), z.string()).optional(),
    })
    .parse(JSON.parse((await readPrivateFile(configFile, 16384)).toString('utf8')));
  const config: FieldEvidenceRequest = {
    root: parsed.root,
    revision: parsed.revision,
    field: parsed.field,
    hook: parsed.hook,
    ...(parsed.prefixes ? { prefixes: parsed.prefixes } : {}),
    ...(parsed.modulePaths ? { modulePaths: parsed.modulePaths } : {}),
  };
  const evidence = await extractFieldEvidence(config);
  const proposal = await fieldEvidenceProposal(config, evidence, project);
  if (!publish) {
    process.stdout.write(JSON.stringify(proposal, null, 2) + '\n');
    return;
  }
  const receipt = await publishFieldProposal(credentialFile!, project, proposal);
  process.stdout.write(JSON.stringify(receipt) + '\n');
}
if (
  process.argv[1] &&
  /publish-field-evidence\.(?:ts|mjs)$/.test(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2)).catch(() => {
    process.stderr.write('Field evidence unavailable or publication unconfirmed.\n');
    process.exitCode = 1;
  });
}
