import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { fixture } from './helpers.js';

const md5 = (value: string) => createHash('md5').update(value).digest('hex');

describe('persistent knowledge index migration', () => {
  let f: Awaited<ReturnType<typeof fixture>> | undefined;

  afterEach(async () => {
    await f?.db.close();
    f = undefined;
  });

  it('backfills safe hashes, indexes new versions transactionally, and seed-binds lookup', async () => {
    f = await fixture();
    const ready = await f.owner.query('SELECT app.health_ready_092() AS ready');
    expect(ready.rows[0]?.ready).toBe(true);
    const session = await f.session(f.project);
    const principal = {
      organizationId: f.org,
      projectId: f.project,
      subjectId: f.subject,
      sessionId: session.id,
      sourcePublisher: false,
      scopes: ['context:read', 'context:publish'] as const,
    };
    const recordId = randomUUID();
    await f.owner.query(
      "INSERT INTO app.records(organization_id,project_id,id,kind,current_version,state,audience,expires_at,created_by) VALUES($1,$2,$3,'api_contract',1,'accepted','project',clock_timestamp()+interval '1 day',$4)",
      [f.org, f.project, recordId, f.subject],
    );
    await f.owner.query(
      "INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,paths,state,created_by) VALUES($1,$2,$3,1,$4,$5,$6,'accepted',$7)",
      [
        f.org,
        f.project,
        recordId,
        'Checkout SAMPLE-642 API',
        'POST /api/checkout uses CheckoutPanelComponent in src/legacy/Card.tsx',
        ['src/checkout/api.ts'],
        f.subject,
      ],
    );

    // Simulate pre-index history. Rerunning the migration derivation must leave
    // an identical index without mutating the original path array.
    await f.owner.query('DELETE FROM app.knowledge_index_edges WHERE record_id=$1', [recordId]);
    for (let pass = 0; pass < 2; pass++) {
      await f.owner.query(
        'SELECT app.populate_knowledge_index_for_version(organization_id,project_id,record_id,version,title,content,paths) FROM app.record_versions WHERE record_id=$1',
        [recordId],
      );
      const backfill = await f.owner.query(
        "SELECT v.paths,replace(e.entity_hash::text,'-','') AS entity_hash FROM app.record_versions v JOIN app.knowledge_index_edges e USING(record_id,version) WHERE v.record_id=$1 AND e.entity_kind='path' ORDER BY e.entity_hash",
        [recordId],
      );
      expect(backfill.rows).toEqual(
        [md5('src/legacy/card.tsx'), md5('src/checkout/api.ts')]
          .sort()
          .map((entity_hash) => ({ paths: ['src/checkout/api.ts'], entity_hash })),
      );
    }
    await f.owner.query('SELECT app.populate_knowledge_index_for_version($1,$2,$3,1,$4,$5,$6)', [
      f.org,
      f.project,
      recordId,
      'Paths',
      'Read src/cartService/file.ts:24:8 and "src/cartService/file.ts". Ignore https://example.test/other.ts ../dir/file.ts /tmp/private.ts dist/app.ts docs/secrets.md src/a.ts?query node_modules/unused/file.ts',
      [],
    ]);
    const derived = await f.owner.query(
      "SELECT entity_kind,replace(entity_hash::text,'-','') marker FROM app.knowledge_index_edges WHERE record_id=$1",
      [recordId],
    );
    expect(derived.rows).toEqual([{ entity_kind: 'path', marker: md5('src/cartservice/file.ts') }]);
    await f.owner.query(
      'SELECT app.populate_knowledge_index_for_version(organization_id,project_id,record_id,version,title,content,paths) FROM app.record_versions WHERE record_id=$1',
      [recordId],
    );
    const storage = await f.owner.query(
      'SELECT DISTINCT pg_column_size(entity_hash) AS bytes FROM app.knowledge_index_edges WHERE record_id=$1',
      [recordId],
    );
    expect(storage.rows).toEqual([{ bytes: 16 }]);
    const kinds = await f.owner.query(
      'SELECT entity_kind,count(*)::text AS count FROM app.knowledge_index_edges WHERE record_id=$1 GROUP BY entity_kind',
      [recordId],
    );
    expect(kinds.rows.map((row) => row.entity_kind)).toEqual(
      expect.arrayContaining(['path', 'ticket', 'component', 'method_api', 'symbol', 'concept']),
    );

    const found = await f.db.transaction(principal, (sql) =>
      sql.query('SELECT * FROM app.lookup_knowledge_index($1,$2,$3,$4)', [
        [recordId],
        ['ticket'],
        [md5('sample-642')],
        20,
      ]),
    );
    expect(found.rows).toEqual([
      expect.objectContaining({ record_id: recordId, version: 1, entity_kind: 'ticket' }),
    ]);

    const denied = await f.db.transaction(principal, (sql) =>
      sql.query('SELECT * FROM app.lookup_knowledge_index($1,$2,$3,$4)', [
        [randomUUID()],
        null,
        null,
        20,
      ]),
    );
    expect(denied.rows).toEqual([]);

    await f.owner.query(
      "INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,paths,state,created_by) VALUES($1,$2,$3,2,'Checkout SAMPLE-643 API','GET /api/checkout-v2',ARRAY['src/checkout/v2.ts'],'accepted',$4)",
      [f.org, f.project, recordId, f.subject],
    );
    await f.owner.query('UPDATE app.records SET current_version=2 WHERE id=$1', [recordId]);
    const current = await f.db.transaction(principal, (sql) =>
      sql.query('SELECT * FROM app.lookup_knowledge_index($1,$2,$3,$4)', [
        [recordId],
        ['ticket'],
        [md5('sample-642')],
        20,
      ]),
    );
    expect(current.rows).toEqual([]);

    await f.owner.query('DELETE FROM app.record_versions WHERE record_id=$1 AND version=2', [
      recordId,
    ]);
    const remaining = await f.owner.query(
      'SELECT count(*)::int AS count FROM app.knowledge_index_edges WHERE record_id=$1 AND version=2',
      [recordId],
    );
    expect(remaining.rows[0]?.count).toBe(0);
  });
});
