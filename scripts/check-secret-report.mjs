import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export function secretFindingCount(reportText) {
  let report;
  try {
    report = JSON.parse(reportText);
  } catch {
    throw new Error('Invalid secret detection report');
  }
  if (
    typeof report !== 'object' ||
    report === null ||
    typeof report.version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(report.version) ||
    !Array.isArray(report.vulnerabilities) ||
    typeof report.scan !== 'object' ||
    report.scan === null ||
    report.scan.type !== 'secret_detection' ||
    report.scan.status !== 'success'
  )
    throw new Error('Invalid secret detection report');
  return report.vulnerabilities.length;
}

async function main() {
  const path = process.argv[2] ?? 'gl-secret-detection-report.json';
  let reportText;
  try {
    reportText = await readFile(path, 'utf8');
  } catch {
    process.stderr.write('Secret detection report is missing or unreadable.\n');
    process.exitCode = 1;
    return;
  }

  let findings;
  try {
    findings = secretFindingCount(reportText);
  } catch {
    process.stderr.write('Secret detection report is malformed.\n');
    process.exitCode = 1;
    return;
  }
  if (findings > 0) {
    process.stderr.write(
      `Secret detection found ${findings} finding(s); inspect the restricted CI report and rotate confirmed exposed credentials.\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write('Secret detection passed (0 findings).\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
