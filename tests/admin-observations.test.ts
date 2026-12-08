import { expect, test } from 'vitest';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAdminObservations } from '../scripts/admin-observations.js';
const org = '00000000-0000-4000-8000-000000000001',
  project = '00000000-0000-4000-8000-000000000002',
  subject = '00000000-0000-4000-8000-000000000003',
  credential = '00000000-0000-4000-8000-000000000004';
test('operator observations refuse other organizations, forged actors, raw content and unsafe files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relory-observations-'));
  const path = join(directory, 'observations.json');
  const scope = {
    organization_id: org,
    projects: [{ id: project }],
    sessions: [{ id: credential, project_id: project, subject_id: subject }],
  };
  const data = {
    organization_id: org,
    generated_at: new Date().toISOString(),
    runs: [
      {
        id: 'trial',
        project_id: project,
        subject_id: subject,
        credential_id: credential,
        harness: 'codex_cli',
        label: 'Trial',
        started_at: new Date().toISOString(),
        finished_at: null,
        status: 'running',
        usage: null,
      },
    ],
  };
  try {
    await writeFile(path, JSON.stringify(data), { mode: 0o600 });
    expect((await readAdminObservations(path, scope)).status).toBe('available');
    for (const value of [
      { ...data, organization_id: project },
      { ...data, runs: [{ ...data.runs[0], subject_id: org }] },
      { ...data, transcript: 'PRIVATE_SOURCE_CANARY' },
    ]) {
      await writeFile(path, JSON.stringify(value));
      expect(await readAdminObservations(path, scope)).toEqual({ status: 'unavailable', runs: [] });
    }
    await writeFile(path, JSON.stringify(data));
    await chmod(path, 0o644);
    expect((await readAdminObservations(path, scope)).status).toBe('unavailable');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
