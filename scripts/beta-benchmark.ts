import process from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPrivateFile } from '../packages/security/src/private-file.js';
import { runBetaSmoke, type BetaSmokeResult } from './beta-smoke.js';

const timingFields = ['connect_ms', 'tool_discovery_ms', 'context_read_ms', 'total_ms'] as const;
type TimingField = (typeof timingFields)[number];

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0;
}

function timingSummary(results: readonly BetaSmokeResult[]): Record<string, unknown> {
  return Object.fromEntries(
    timingFields.map((field: TimingField) => {
      const values = results.map((result) => result[field]);
      return [
        field,
        {
          p50: percentile(values, 0.5),
          p95: percentile(values, 0.95),
          max: Math.max(...values),
        },
      ];
    }),
  );
}

function parseSampleCount(value: string | undefined): number {
  if (value === undefined) return 20;
  if (!/^[0-9]{1,2}$/.test(value)) throw new Error('Sample count must be an integer from 5 to 30');
  const count = Number(value);
  if (!Number.isInteger(count) || count < 5 || count > 30)
    throw new Error('Sample count must be an integer from 5 to 30');
  return count;
}

async function main(): Promise<void> {
  const credentialPath = process.argv[2];
  if (!credentialPath)
    throw new Error('Usage: beta:benchmark <private-credential-file> [samples:5-30]');
  const samples = parseSampleCount(process.argv[3]);
  if (process.argv.length > 4) throw new Error('Too many arguments');

  let credential: { token?: unknown; mcp_url?: unknown; project_id?: unknown };
  try {
    credential = JSON.parse(
      (await readPrivateFile(resolve(credentialPath), 8192)).toString('utf8'),
    ) as typeof credential;
  } catch {
    throw new Error('Could not read a valid private credential file');
  }
  if (
    typeof credential.token !== 'string' ||
    !/^ctx_[A-Za-z0-9_-]{43}$/.test(credential.token) ||
    typeof credential.project_id !== 'string' ||
    typeof credential.mcp_url !== 'string'
  )
    throw new Error('Private credential file has an invalid shape');

  const endpoint = credential.mcp_url;
  const token = credential.token;
  const projectId = credential.project_id;
  const warmupCount = 2;
  let expected: BetaSmokeResult | undefined;
  for (let index = 0; index < warmupCount; index++) {
    expected = await runBetaSmoke(endpoint, token, projectId);
  }

  const results: BetaSmokeResult[] = [];
  for (let index = 0; index < samples; index++) {
    const result = await runBetaSmoke(endpoint, token, projectId);
    if (
      result.project_id !== expected?.project_id ||
      result.tool_count !== expected.tool_count ||
      result.response_bytes > 4096
    )
      throw new Error('Authenticated smoke result changed or exceeded its response bound');
    results.push(result);
  }

  const responseSizes = results.map((result) => result.response_bytes);
  process.stdout.write(
    `Beta MCP benchmark passed: ${JSON.stringify({
      project_id: projectId,
      samples,
      warmups: warmupCount,
      result_count: results.at(-1)?.result_count ?? 0,
      response_bytes: {
        min: Math.min(...responseSizes),
        max: Math.max(...responseSizes),
      },
      latency_ms: timingSummary(results),
    })}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    process.stderr.write(
      'Beta MCP benchmark failed. Check the private credential, project URL, token scope, and service readiness; no token or retrieved context was printed.\n',
    );
    process.exitCode = 1;
  });
}
