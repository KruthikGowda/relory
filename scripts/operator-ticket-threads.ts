import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { uuid } from '../packages/domain/src/index.js';
import { assertSafe } from '../packages/security/src/index.js';
import { operatorPool } from './operator-database.js';

const text = (bytes: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(bytes)
    .refine((value) => Buffer.byteLength(value) <= bytes);
const fact = z.strictObject({ label: text(120), body: text(700) });
const create = z.strictObject({
  organization_id: uuid,
  ticket: z.string().regex(/^[A-Z][A-Z0-9]{1,15}-[0-9]{1,12}$/),
  title: text(160),
  objective: text(800),
  lead_id: uuid,
  owner_id: uuid,
  participants: z
    .array(z.strictObject({ subject_id: uuid, project_id: uuid }))
    .min(2)
    .max(24),
  facts: z.array(fact).max(24).default([]),
  approved_for_exact_audience: z.literal(true),
});
const target = z.strictObject({ organization_id: uuid, thread_id: uuid });
const addFact = target.extend({ ...fact.shape, approved_for_exact_audience: z.literal(true) });
const member = target.extend({ subject_id: uuid });

try {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += String(chunk);
    if (Buffer.byteLength(raw) > 32000) throw Error('Input limit');
  }
  const action = z.enum(['create', 'add-fact', 'withdraw', 'disable']).parse(process.argv[2]);
  const payload: unknown = JSON.parse(raw);
  const pool = await operatorPool();
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let result: Record<string, unknown>;
      if (action === 'create') {
        const input = create.parse(payload);
        await assertSafe({
          ticket: input.ticket,
          title: input.title,
          objective: input.objective,
          facts: input.facts,
        });
        const participants = new Set(input.participants.map((entry) => entry.subject_id));
        if (
          participants.size !== input.participants.length ||
          !participants.has(input.lead_id) ||
          !participants.has(input.owner_id)
        )
          throw Error('Invalid participant roster');
        const id = randomUUID();
        await client.query(
          `INSERT INTO app.ticket_threads(id,organization_id,ticket,title,objective,lead_id,owner_id)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            id,
            input.organization_id,
            input.ticket,
            input.title,
            input.objective,
            input.lead_id,
            input.owner_id,
          ],
        );
        for (const entry of input.participants) {
          const inserted = await client.query(
            `INSERT INTO app.ticket_thread_members(organization_id,thread_id,subject_id,project_id)
             SELECT $1,$2,$3,$4 FROM app.memberships m
             JOIN app.organization_memberships o ON o.organization_id=m.organization_id AND o.subject_id=m.subject_id
             JOIN app.subjects s ON s.organization_id=m.organization_id AND s.id=m.subject_id
             WHERE m.organization_id=$1 AND m.subject_id=$3 AND m.project_id=$4 AND NOT o.disabled AND NOT s.disabled`,
            [input.organization_id, id, entry.subject_id, entry.project_id],
          );
          if (inserted.rowCount !== 1) throw Error('Project membership required');
        }
        for (const entry of input.facts)
          await client.query(
            'INSERT INTO app.ticket_thread_facts(thread_id,label,body) VALUES($1,$2,$3)',
            [id, entry.label, entry.body],
          );
        await client.query('UPDATE app.ticket_threads SET sealed=true WHERE id=$1', [id]);
        result = { thread_id: id };
      } else if (action === 'add-fact') {
        const input = addFact.parse(payload);
        await assertSafe({ label: input.label, body: input.body });
        const inserted = await client.query(
          `INSERT INTO app.ticket_thread_facts(thread_id,label,body)
           SELECT id,$3,$4 FROM app.ticket_threads WHERE organization_id=$1 AND id=$2 AND sealed AND NOT disabled
           RETURNING id`,
          [input.organization_id, input.thread_id, input.label, input.body],
        );
        if (inserted.rowCount !== 1) throw Error('Thread unavailable');
        result = { fact_id: inserted.rows[0]!.id };
      } else {
        const input = action === 'withdraw' ? member.parse(payload) : target.parse(payload);
        const changed =
          'subject_id' in input
            ? await client.query(
                'UPDATE app.ticket_thread_members SET disabled=true WHERE organization_id=$1 AND thread_id=$2 AND subject_id=$3',
                [input.organization_id, input.thread_id, input.subject_id],
              )
            : await client.query(
                'UPDATE app.ticket_threads SET disabled=true WHERE organization_id=$1 AND id=$2',
                [input.organization_id, input.thread_id],
              );
        if (changed.rowCount !== 1) throw Error('Target unavailable');
        result = { updated: true };
      }
      await client.query('COMMIT');
      process.stdout.write(JSON.stringify(result) + '\n');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
} catch {
  process.stderr.write(
    'Ticket thread setup failed. Check the input, memberships and operator connection.\n',
  );
  process.exitCode = 1;
}
