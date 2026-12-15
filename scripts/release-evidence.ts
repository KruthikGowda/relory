import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  ScopedReleaseProviderReader,
  releaseProviderConfigSchema,
  resolveReleaseEvidence,
  publishReleaseEvidence,
} from '../packages/connectors/src/index.js';

async function readConfig(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > 65536 ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new Error('invalid configuration');
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (
    args.length < 2 ||
    args.length > 3 ||
    args[0] !== '--config' ||
    (args.length === 3 && args[2] !== '--publish')
  )
    throw new Error('invalid arguments');
  const config = releaseProviderConfigSchema.parse(await readConfig(args[1]!));
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 16384) throw new Error('invalid request');
    chunks.push(bytes);
  }
  const request: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const secrets = (name: string) => process.env[name];
  const evidence = await resolveReleaseEvidence(
    new ScopedReleaseProviderReader(config, secrets),
    request,
  );
  if (!evidence) throw new Error('evidence unavailable');
  if (args[2] === '--publish' && !(await publishReleaseEvidence(config, secrets, evidence)))
    throw new Error('proposal unavailable');
  process.stdout.write(JSON.stringify({ evidence, proposed: args[2] === '--publish' }) + '\n');
}

main().catch(() => {
  // Provider errors, credentials, request content and URLs never reach logs.
  process.stderr.write('Release evidence unavailable. Check operator configuration and access.\n');
  process.exitCode = 1;
});
