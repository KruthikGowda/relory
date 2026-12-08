import { expect, it } from 'vitest';
import { secretFindingCount } from '../scripts/check-secret-report.mjs';

const successfulReport = {
  version: '15.2.5',
  scan: { type: 'secret_detection', status: 'success' },
  vulnerabilities: [],
};

it('accepts only a successful Secret Detection report with a schema version', () => {
  expect(secretFindingCount(JSON.stringify(successfulReport))).toBe(0);
});

it('rejects incomplete or unsuccessful reports, even when they contain no findings', () => {
  const invalidReports = [
    { vulnerabilities: [] },
    { ...successfulReport, version: undefined },
    { ...successfulReport, scan: { type: 'secret_detection', status: 'failure' } },
    { ...successfulReport, scan: { type: 'sast', status: 'success' } },
  ];

  for (const report of invalidReports)
    expect(() => secretFindingCount(JSON.stringify(report))).toThrow(
      'Invalid secret detection report',
    );
});

it('counts findings so the gate can fail without printing report contents', () => {
  expect(
    secretFindingCount(
      JSON.stringify({ ...successfulReport, vulnerabilities: [{ id: 'synthetic' }] }),
    ),
  ).toBe(1);
});
