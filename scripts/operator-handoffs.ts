import { z } from 'zod';
import { uuid } from '../packages/domain/src/index.js';
import { assertSafe } from '../packages/security/src/index.js';
import { coordinationEnvironment } from '../packages/application/src/direct-handoffs.js';
import { operatorPool } from './operator-database.js';

const create = z.strictObject({
  organization_id: uuid,
  sender_id: uuid,
  recipient_id: uuid,
  source_project_id: uuid,
  destination_project_id: uuid,
  template_name: z.string().trim().min(1).max(120),
  approved_request: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .refine((value) => Buffer.byteLength(value) <= 1000),
});
const disable = z.strictObject({ organization_id: uuid, template_id: uuid });
const connect = z.strictObject({
  organization_id: uuid,
  first_subject_id: uuid,
  first_project_id: uuid,
  second_subject_id: uuid,
  second_project_id: uuid,
  environments: z
    .array(coordinationEnvironment)
    .min(1)
    .max(4)
    .refine((values) => new Set(values).size === values.length),
  approved_for_structured_updates: z.literal(true),
});

try {
  let input = '';
  for await (const chunk of process.stdin) {
    input += String(chunk);
    if (Buffer.byteLength(input) > 4096) throw new Error('Input limit');
  }
  const action = z.enum(['create', 'connect', 'disable']).parse(process.argv[2]);
  const payload: unknown = JSON.parse(input);
  if (action === 'create') {
    const row = create.parse(payload);
    await assertSafe({ label: row.template_name, request: row.approved_request });
    const pool = await operatorPool();
    try {
      const result = await pool.query(
        `INSERT INTO app.direct_handoff_routes(
          organization_id,sender_id,recipient_id,source_project_id,destination_project_id,
          template_name,approved_request
        )
        SELECT $1,$2,$3,$4,$5,$6,$7
        FROM app.organization_memberships s
        JOIN app.organization_memberships r ON r.organization_id=s.organization_id AND r.subject_id=$3
        JOIN app.subjects su ON su.organization_id=s.organization_id AND su.id=s.subject_id AND NOT su.disabled
        JOIN app.subjects ru ON ru.organization_id=r.organization_id AND ru.id=r.subject_id AND NOT ru.disabled
        JOIN app.operator_subject_profiles sp ON sp.organization_id=s.organization_id AND sp.subject_id=s.subject_id
        JOIN app.operator_subject_profiles rp ON rp.organization_id=r.organization_id AND rp.subject_id=r.subject_id
        JOIN app.memberships src ON src.organization_id=s.organization_id AND src.subject_id=s.subject_id AND src.project_id=$4
        JOIN app.memberships dst ON dst.organization_id=r.organization_id AND dst.subject_id=r.subject_id AND dst.project_id=$5
        WHERE s.organization_id=$1 AND s.subject_id=$2 AND NOT s.disabled AND NOT r.disabled
        AND src.role IN ('contributor','maintainer') AND dst.role IN ('contributor','maintainer')
        RETURNING id`,
        [
          row.organization_id,
          row.sender_id,
          row.recipient_id,
          row.source_project_id,
          row.destination_project_id,
          row.template_name,
          row.approved_request,
        ],
      );
      if (result.rowCount !== 1) throw new Error('Eligible participants required');
      process.stdout.write(JSON.stringify({ template_id: result.rows[0]!.id }) + '\n');
    } finally {
      await pool.end();
    }
  } else if (action === 'connect') {
    const row = connect.parse(payload);
    const pool = await operatorPool();
    try {
      const result = await pool.query(
        `WITH eligible AS (
          SELECT v.* FROM (VALUES ($2::uuid,$3::uuid),($4::uuid,$5::uuid)) v(subject_id,project_id)
          JOIN app.organization_memberships om ON om.organization_id=$1 AND om.subject_id=v.subject_id AND NOT om.disabled
          JOIN app.subjects s ON s.organization_id=om.organization_id AND s.id=om.subject_id AND NOT s.disabled
          JOIN app.operator_subject_profiles profile ON profile.organization_id=om.organization_id AND profile.subject_id=om.subject_id
          JOIN app.memberships m ON m.organization_id=om.organization_id AND m.subject_id=om.subject_id AND m.project_id=v.project_id
          WHERE m.role IN ('contributor','maintainer')
        )
        INSERT INTO app.direct_handoff_routes(organization_id,sender_id,recipient_id,source_project_id,
          destination_project_id,template_name,approved_request,update_environments)
        SELECT $1,s.subject_id,r.subject_id,s.project_id,r.project_id,'Direct coordination',
          'Structured coordination update',$6 FROM eligible s CROSS JOIN eligible r
        WHERE s.subject_id<>r.subject_id AND s.project_id<>r.project_id
        RETURNING id`,
        [
          row.organization_id,
          row.first_subject_id,
          row.first_project_id,
          row.second_subject_id,
          row.second_project_id,
          row.environments,
        ],
      );
      if (result.rowCount !== 2) throw new Error('Two eligible participants required');
      process.stdout.write(
        JSON.stringify({ route_ids: result.rows.map((route) => route.id) }) + '\n',
      );
    } finally {
      await pool.end();
    }
  } else {
    const row = disable.parse(payload);
    const pool = await operatorPool();
    try {
      const result = await pool.query(
        'UPDATE app.direct_handoff_routes SET disabled=true WHERE organization_id=$1 AND id=$2',
        [row.organization_id, row.template_id],
      );
      if (result.rowCount !== 1) throw new Error('Template not found');
      process.stdout.write('Handoff template disabled.\n');
    } finally {
      await pool.end();
    }
  }
} catch {
  process.stderr.write(
    'Handoff template operation failed. Check input, participant membership and operator connection.\n',
  );
  process.exitCode = 1;
}
