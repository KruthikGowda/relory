import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { expect, it } from 'vitest';

it('scans repository secrets and gates the pipeline without sharing database test variables', async () => {
  const source = await readFile(new URL('../.gitlab-ci.yml', import.meta.url), 'utf8');
  const config = parse(source) as Record<string, unknown>;
  const verify = config.verify as { variables: Record<string, string> };
  const scanner = config.secret_detection as {
    stage: string;
    allow_failure: boolean;
    rules: Array<{ when: string }>;
    artifacts: {
      access: string;
      expire_in: string;
      reports: { secret_detection: string };
      paths: string[];
    };
  };
  const gate = config.secret_detection_gate as {
    stage: string;
    needs: Array<{ job: string; artifacts: boolean }>;
    rules: Array<{ when: string }>;
    script: string[];
  };

  expect(config.include).toEqual([{ template: 'Jobs/Secret-Detection.gitlab-ci.yml' }]);
  expect(config.services).toBeUndefined();
  expect(config.variables).toBeUndefined();
  expect(verify.variables.TEST_POSTGRES_URL).toBe('postgresql://postgres@postgres:5432/postgres');
  expect(verify.variables.PGPASSWORD).toBeTruthy();
  expect(verify.variables.TEST_APP_PASSWORD).toBeUndefined();
  expect(scanner).toMatchObject({
    stage: 'verify',
    allow_failure: false,
    rules: [{ when: 'always' }],
    artifacts: {
      access: 'none',
      expire_in: '1 day',
      reports: { secret_detection: 'gl-secret-detection-report.json' },
      paths: ['gl-secret-detection-report.json'],
    },
  });
  expect(gate).toMatchObject({
    stage: 'security_gate',
    needs: [{ job: 'secret_detection', artifacts: true }],
    rules: [{ when: 'always' }],
    script: ['node scripts/check-secret-report.mjs gl-secret-detection-report.json'],
  });
});
