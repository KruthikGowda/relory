import { observationsSchema } from './harness-usage.js';
import { assertSafe, readPrivateFile } from '../packages/security/src/index.js';
type Scope = {
  organization_id: unknown;
  projects?: { id: string }[];
  sessions?: { id: string; project_id: string; subject_id: string }[];
};
export async function readAdminObservations(path: string, snapshot: Scope) {
  try {
    const data = observationsSchema.parse(
      JSON.parse((await readPrivateFile(path, 262144)).toString('utf8')),
    );
    if (data.organization_id !== snapshot.organization_id) throw Error('Organization mismatch');
    const projects = new Set(snapshot.projects?.map((p) => p.id));
    for (const run of data.runs) {
      if (
        !projects.has(run.project_id) ||
        !snapshot.sessions?.some(
          (s) =>
            s.id === run.credential_id &&
            s.project_id === run.project_id &&
            s.subject_id === run.subject_id,
        )
      )
        throw Error('Unknown run identity');
      await assertSafe({ label: run.label });
    }
    return { status: 'available' as const, ...data };
  } catch {
    return { status: 'unavailable' as const, runs: [] };
  }
}
