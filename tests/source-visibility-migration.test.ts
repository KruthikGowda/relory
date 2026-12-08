import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

describe('source visibility gate migration', () => {
  let engine: PGlite | undefined;

  afterEach(async () => {
    await engine?.close();
    engine = undefined;
  });

  it('disables unverified existing sources and scrubs their derived shared content', async () => {
    engine = new PGlite();
    await engine.exec('CREATE ROLE context_app');
    const migrationFiles = (await readdir(new URL('../migrations/', import.meta.url)))
      .filter(
        (name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name < '018_source_visibility_gate.sql',
      )
      .sort();
    for (const file of migrationFiles)
      await engine.exec(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));

    const organizationId = randomUUID();
    const providerId = randomUUID();
    const consumerId = randomUUID();
    const subjectId = randomUUID();
    const sourceId = randomUUID();
    const recordId = randomUUID();
    await engine.query('INSERT INTO app.organizations(id,name) VALUES($1,$2)', [
      organizationId,
      'Migration test',
    ]);
    await engine.query(
      'INSERT INTO app.projects(id,organization_id,name,share_contracts) VALUES($1,$2,$3,true),($4,$2,$5,false)',
      [providerId, organizationId, 'Provider', consumerId, 'Consumer'],
    );
    await engine.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
      subjectId,
      organizationId,
    ]);
    await engine.query(
      `INSERT INTO app.source_registry(
         id,organization_id,project_id,source_type,source_ref,
         webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag,
         provider_credential_ciphertext,provider_credential_nonce,provider_credential_tag
       ) VALUES($1,$2,$3,'gitlab_project','group/library',$4,$5,$6,$7,$8,$9)`,
      [
        sourceId,
        organizationId,
        providerId,
        Buffer.alloc(32, 1),
        Buffer.alloc(12, 2),
        Buffer.alloc(16, 3),
        Buffer.from('encrypted'),
        Buffer.alloc(12, 4),
        Buffer.alloc(16, 5),
      ],
    );
    await engine.query(
      `INSERT INTO app.records(
         organization_id,project_id,id,kind,current_version,state,audience,expires_at,created_by
       ) VALUES($1,$2,$3,'component_contract',1,'accepted','consumers',clock_timestamp()+interval '1 day',$4)`,
      [organizationId, providerId, recordId, subjectId],
    );
    await engine.query(
      `INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,paths,state,created_by)
       VALUES($1,$2,$3,1,'Library contract','Private source contract text',ARRAY['packages/library'],'accepted',$4)`,
      [organizationId, providerId, recordId, subjectId],
    );
    await engine.query(
      'INSERT INTO app.source_record_lineage(organization_id,project_id,source_id,record_id) VALUES($1,$2,$3,$4)',
      [organizationId, providerId, sourceId, recordId],
    );
    await engine.query(
      'INSERT INTO app.dependencies(organization_id,consumer_project_id,provider_project_id) VALUES($1,$2,$3)',
      [organizationId, consumerId, providerId],
    );

    await engine.exec(
      await readFile(
        new URL('../migrations/018_source_visibility_gate.sql', import.meta.url),
        'utf8',
      ),
    );

    const source = await engine.query<{
      state: string;
      all_project_members_authorized: boolean;
      webhook_secret_ciphertext: Uint8Array | null;
      provider_credential_ciphertext: Uint8Array | null;
    }>(
      `SELECT state,all_project_members_authorized,webhook_secret_ciphertext,provider_credential_ciphertext
       FROM app.source_registry WHERE id=$1`,
      [sourceId],
    );
    expect(source.rows[0]).toMatchObject({
      state: 'disabled',
      all_project_members_authorized: false,
      webhook_secret_ciphertext: null,
      provider_credential_ciphertext: null,
    });
    const record = await engine.query<{ state: string; audience: string }>(
      'SELECT state,audience FROM app.records WHERE id=$1',
      [recordId],
    );
    expect(record.rows[0]).toMatchObject({ state: 'revoked', audience: 'project' });
    const history = await engine.query<{ content: string }>(
      'SELECT content FROM app.record_versions WHERE record_id=$1',
      [recordId],
    );
    expect(history.rows).toEqual([
      { content: 'Source access was disabled; derived content was removed.' },
      { content: 'Source access was disabled; derived content was removed.' },
    ]);
    const ledger = await engine.query<{ reason: string }>(
      'SELECT reason FROM app.deletion_ledger WHERE record_id=$1',
      [recordId],
    );
    expect(ledger.rows).toEqual([{ reason: 'source_disabled' }]);
  });
});
