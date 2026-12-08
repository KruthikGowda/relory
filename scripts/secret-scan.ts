import { execFileSync } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { createEngine } from '@secretlint/node';

type Finding = Readonly<{ filePath: string; ruleId: string }>;

const engine = await createEngine({
  formatter: 'json',
  color: false,
  terminalLink: false,
  maskSecrets: true,
  configFileJSON: {
    rules: [
      {
        id: '@secretlint/secretlint-rule-preset-recommend',
        rules: [{ id: '@secretlint/secretlint-rule-filter-comments', disabled: true }],
      },
    ],
  },
});

export async function scanSecretFiles(
  filePathList: readonly string[],
): Promise<readonly Finding[]> {
  const result = await engine.executeOnFiles({ filePathList: [...filePathList] });
  let report: unknown;
  try {
    report = JSON.parse(result.output);
  } catch {
    throw new Error('Secret scanner returned an invalid report');
  }
  if (
    !Array.isArray(report) ||
    !report.every(
      (file) =>
        typeof file === 'object' &&
        file !== null &&
        typeof file.filePath === 'string' &&
        Array.isArray(file.messages) &&
        file.messages.every(
          (message: unknown) =>
            typeof message === 'object' &&
            message !== null &&
            'ruleId' in message &&
            typeof message.ruleId === 'string',
        ),
    )
  )
    throw new Error('Secret scanner returned an invalid report');

  const files = report as Array<{ filePath: string; messages: Array<{ ruleId: string }> }>;
  const findings: Finding[] = files.flatMap((file) =>
    file.messages.map((message: { ruleId: string }) => ({
      filePath: file.filePath as string,
      ruleId: message.ruleId,
    })),
  );
  if (!result.ok && findings.length === 0)
    throw new Error('Secret scanner failed without a finding report');
  return findings;
}

async function listRepositoryFiles(): Promise<string[]> {
  const output = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    {
      encoding: 'buffer',
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const filePaths = output.toString('utf8').split('\0').filter(Boolean);
  for (const filePath of filePaths) {
    let metadata;
    try {
      metadata = await lstat(filePath);
    } catch {
      throw new Error('A repository file could not be inspected');
    }
    if (metadata.isSymbolicLink())
      throw new Error('Secret scan cannot safely follow repository symlinks');
  }
  return filePaths;
}

async function main(): Promise<void> {
  let files: string[];
  try {
    files = await listRepositoryFiles();
  } catch {
    process.stderr.write('Secret scan could not safely enumerate repository files.\n');
    process.exitCode = 1;
    return;
  }

  let findings: readonly Finding[];
  try {
    findings = await scanSecretFiles(files);
  } catch {
    process.stderr.write('Secret scan failed closed; no file contents were printed.\n');
    process.exitCode = 1;
    return;
  }

  if (findings.length > 0) {
    process.stderr.write(`Secret scan found ${findings.length} finding(s):\n`);
    for (const finding of findings)
      process.stderr.write(`- ${resolve(finding.filePath)} (${finding.ruleId})\n`);
    process.stderr.write(
      'Review and rotate confirmed exposed credentials; matched values were not printed.\n',
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`Secret scan passed (${files.length} repository files, 0 findings).\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main();
