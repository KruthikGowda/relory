import { z } from 'zod';
import { uuid } from '../packages/domain/src/index.js';
import { assertSafe } from '../packages/security/src/index.js';
import {
  coordinationEnvironment,
  workstreamSlug,
} from '../packages/application/src/direct-handoffs.js';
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
const workstream = z.strictObject({
  organization_id: uuid,
  slug: workstreamSlug.refine((slug) => slug !== 'general' && slug !== 'auto'),
  label: z
    .string()
    .trim()
    .min(1)
    .refine((value) => Buffer.byteLength(value) <= 80 && !/[\p{Cc}\p{Cf}]/u.test(value)),
  route_ids: z
    .array(uuid)
    .min(1)
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length),
});
const team = workstream.extend({
  slug: workstreamSlug,
  default_workstream: workstreamSlug,
  route_ids: z
    .array(uuid)
    .min(1)
    .max(48)
    .refine((ids) => new Set(ids).size === ids.length),
});
const teamDirectory = z.strictObject({
  organization_id: uuid,
  teams: z
    .array(
      z.strictObject({
        slug: team.shape.slug,
        label: team.shape.label,
        default_workstream: workstream.shape.slug,
        member_usernames: z.array(z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$/)).max(24),
      }),
    )
    .min(1)
    .max(24)
    .refine((entries) => new Set(entries.map((entry) => entry.slug)).size === entries.length),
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
  const action = z
    .enum(['create', 'connect', 'disable', 'workstream', 'team', 'team-directory'])
    .parse(process.argv[2]);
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
  } else if (action === 'team-directory') {
    const directory = teamDirectory.parse(payload);
    await assertSafe(directory.teams);
    const pool = await operatorPool();
    try {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const entries = [];
        for (const entry of directory.teams) {
          if (entry.default_workstream === entry.slug) {
            await client.query(
              `INSERT INTO app.handoff_workstreams(organization_id,slug,label)
               VALUES($1,$2,$3) ON CONFLICT(organization_id,slug) DO NOTHING`,
              [directory.organization_id, entry.slug, entry.label],
            );
          }
          await client.query(
            `INSERT INTO app.handoff_teams(organization_id,slug,label,default_workstream_id)
             SELECT $1,$2,$3,id FROM app.handoff_workstreams WHERE organization_id=$1 AND slug=$4
             ON CONFLICT(organization_id,slug) DO NOTHING`,
            [directory.organization_id, entry.slug, entry.label, entry.default_workstream],
          );
          const result = await client.query(
            `SELECT t.id FROM app.handoff_teams t JOIN app.handoff_workstreams w
             ON w.id=t.default_workstream_id AND w.organization_id=t.organization_id
             WHERE t.organization_id=$1 AND t.slug=$2 AND w.slug=$3`,
            [directory.organization_id, entry.slug, entry.default_workstream],
          );
          const id = result.rows[0]?.id;
          if (!id) throw new Error('Team default workstream required');
          for (const username of new Set(
            entry.member_usernames.map((value) => value.toLowerCase()),
          )) {
            const people = await client.query(
              `SELECT subject_id FROM app.operator_subject_profiles
               WHERE organization_id=$1 AND lower(username)=$2 LIMIT 2`,
              [directory.organization_id, username],
            );
            if (people.rowCount !== 1) throw new Error('Exactly one onboarded identity required');
            const assigned = await client.query(
              'SELECT app.assign_handoff_team_member($1,$2) AS assigned',
              [id, people.rows[0]!.subject_id],
            );
            if (assigned.rows[0]?.assigned !== true)
              throw new Error('Live teammate identity required');
          }
          entries.push({ slug: entry.slug });
        }
        await client.query('COMMIT');
        process.stdout.write(JSON.stringify({ teams: entries }) + '\n');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  } else if (action === 'team') {
    const row = team.parse(payload);
    await assertSafe(row.label);
    const pool = await operatorPool();
    try {
      const result = await pool.query('SELECT app.set_handoff_team($1,$2,$3,$4,$5) AS id', [
        row.organization_id,
        row.slug,
        row.label,
        row.default_workstream,
        row.route_ids,
      ]);
      const id = result.rows[0]?.id;
      if (!id) throw new Error('Eligible team routes required');
      process.stdout.write(JSON.stringify({ team_id: id }) + '\n');
    } finally {
      await pool.end();
    }
  } else if (action === 'workstream') {
    const row = workstream.parse(payload);
    await assertSafe(row.label);
    const pool = await operatorPool();
    try {
      const result = await pool.query(
        `WITH eligible AS (
          SELECT id FROM app.direct_handoff_routes
          WHERE organization_id=$1 AND id=ANY($4::uuid[]) AND NOT disabled
            AND cardinality(update_environments)>0
        ), workstream AS (
          INSERT INTO app.handoff_workstreams(organization_id,slug,label)
          SELECT $1,$2,$3 WHERE (SELECT count(*) FROM eligible)=cardinality($4::uuid[])
          ON CONFLICT(organization_id,slug) DO UPDATE SET label=EXCLUDED.label
          RETURNING id
        ), links AS (
          INSERT INTO app.handoff_workstream_routes(workstream_id,route_id)
          SELECT w.id,r.id FROM workstream w CROSS JOIN eligible r ON CONFLICT DO NOTHING
        )
        SELECT id FROM workstream`,
        [row.organization_id, row.slug, row.label, row.route_ids],
      );
      if (result.rowCount !== 1) throw new Error('Eligible routes required');
      process.stdout.write(JSON.stringify({ workstream_id: result.rows[0]!.id }) + '\n');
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
