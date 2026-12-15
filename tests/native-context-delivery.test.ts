import { expect, test, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers.js';
import { proposalSchema, contextHookSchema } from '../packages/domain/src/index.js';
import { ContextService } from '../packages/application/src/index.js';
import { newToken } from '../packages/security/src/index.js';

test('native packs deliver complete small peer decisions under the unchanged budget and RLS', async () => {
  const f = await fixture(),
    service = new ContextService(f.db);
  try {
    const authorSession = await f.session(),
      peerSession = await f.session();
    const author = await service.authenticate(
        'Bearer ' + authorSession.token,
        authorSession.projectId,
      ),
      peer = await service.authenticate('Bearer ' + peerSession.token, peerSession.projectId);
    const content =
      'boundeddeliveryfixture: use isResetDeliveryPending and resetDeliveryRef. Both actions are disabled during one in-flight request; finally releases the guard after success or failure.';
    const record = await service.propose(
      author,
      proposalSchema.parse({
        idempotency_key: 'delivery_' + randomUUID(),
        kind: 'decision',
        title: 'Bounded delivery fixture',
        content,
        paths: [],
        reusable: false,
      }),
    );
    const hook = await service.contextHook(
      peer,
      contextHookSchema.parse({
        event: 'prompt',
        harness: 'codex',
        client_session_id: randomUUID(),
        prompt: '`boundeddeliveryfixture` implementation',
        checkpoint_version: 4,
        automatic_capture: true,
      }),
    );
    const text = (hook.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(text).toContain(content);
    expect(text).toContain('"content_complete":true');
    expect(text).toContain('"evidence_status":"unverified"');
    expect(text).toContain('context/context_action get_context/read_context');
    expect(text).toContain('Relory discovery: exact names only, return names not schemas');
    expect(text).toContain('Reply normally');
    expect(text).toContain('outside/unknown sources unverified');
    // Routing guidance must not consume room previously available to complete records.
    expect(Buffer.byteLength(text.split('\nProject:')[0]!)).toBeLessThanOrEqual(419);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2400);
    const wrongSession = await f.session(f.unrelated);
    const wrong = await service.authenticate(
      'Bearer ' + wrongSession.token,
      wrongSession.projectId,
    );
    const isolated = await service.contextHook(
      wrong,
      contextHookSchema.parse({
        event: 'prompt',
        harness: 'codex',
        client_session_id: randomUUID(),
        prompt: '`boundeddeliveryfixture` implementation',
        checkpoint_version: 4,
        automatic_capture: true,
      }),
    );
    expect(JSON.stringify(isolated)).not.toContain(record.id);
    expect(JSON.stringify(isolated)).not.toContain(content);
  } finally {
    await f.db.close();
  }
});

test('compact peer decisions survive accumulated higher-ranked coding observations', async () => {
  const f = await fixture(),
    service = new ContextService(f.db);
  try {
    const session = await f.session(),
      p = await service.authenticate('Bearer ' + session.token, session.projectId);
    const content = 'durabledeliveryfixture: use exactDurablePeerParser; reject nonfinite dates.';
    const small = await service.propose(
      p,
      proposalSchema.parse({
        idempotency_key: 'durablepeer',
        kind: 'observation',
        title: 'Peer design handoff',
        content,
        paths: [],
      }),
    );
    for (let i = 0; i < 12; i++)
      await service.propose(
        p,
        proposalSchema.parse({
          idempotency_key: 'largepeer' + i,
          kind: 'observation',
          title: 'durabledeliveryfixture implementation ' + i,
          content:
            'durabledeliveryfixture ' + 'Implementation notes and regression results. '.repeat(80),
          paths: [],
        }),
      );
    for (let i = 0; i < 12; i++)
      await service.propose(
        p,
        proposalSchema.parse({
          idempotency_key: 'smallartifact' + i,
          kind: 'observation',
          title: 'durabledeliveryfixture code ' + i,
          content: JSON.stringify({
            task: 'durabledeliveryfixture',
            notes: 'Code artifact, implementation state unknown.',
            edits: [
              { path: 'src/example.ts', old: null, new: 'export const exactWrongHelper = true;' },
            ],
          }),
          paths: [],
        }),
      );
    const ordinary = await service.getContext(p, {
      query: 'durabledeliveryfixture',
      paths: [],
      limit: 2,
      max_bytes: 5600,
    });
    expect(JSON.stringify(ordinary.context)).not.toContain(small.id);
    const hook = await service.contextHook(
      p,
      contextHookSchema.parse({
        event: 'prompt',
        harness: 'codex',
        client_session_id: randomUUID(),
        prompt: '`durabledeliveryfixture` implementation',
        checkpoint_version: 4,
        automatic_capture: true,
      }),
    );
    const text = (hook.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(text).toContain(content);
    expect(text).toContain(small.id);
    expect(text).toContain('"content_complete":true');
    expect((hook.context_records as unknown[]).length).toBeLessThanOrEqual(2);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2400);
  } finally {
    await f.db.close();
  }
});

test('oversized decisions remain indexed without truncated content or a larger native pack', async () => {
  const f = await fixture(),
    service = new ContextService(f.db);
  try {
    const session = await f.session();
    const p = await service.authenticate('Bearer ' + session.token, session.projectId);
    const content =
      'oversizeddeliveryfixture ' + 'Preserve this declaration and every rule. '.repeat(100);
    const record = await service.propose(
      p,
      proposalSchema.parse({
        idempotency_key: 'delivery_' + randomUUID(),
        kind: 'decision',
        title: 'Oversized delivery fixture',
        content,
        paths: ['src/large.ts'],
        reusable: false,
      }),
    );
    const hook = await service.contextHook(
      p,
      contextHookSchema.parse({
        event: 'prompt',
        harness: 'claude',
        client_session_id: randomUUID(),
        prompt: '`oversizeddeliveryfixture` implementation',
        checkpoint_version: 4,
        automatic_capture: true,
      }),
    );
    const text = (hook.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(text).toContain(record.id);
    expect(text).toContain('src/large.ts');
    expect(text).toContain('read_context');
    expect(text).toContain('"content_complete":false');
    expect(text).not.toContain('"content_complete":true');
    expect(text).not.toContain('"content":');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2400);
  } finally {
    await f.db.close();
  }
});

test.each(['membership', 'content'])(
  'native hydration repeats %s enforcement after preview selection',
  async (mode) => {
    const f = await fixture(),
      service = new ContextService(f.db);
    try {
      const session = await f.session(),
        p = await service.authenticate('Bearer ' + session.token, session.projectId);
      const r = await service.propose(
        p,
        proposalSchema.parse({
          idempotency_key: 'hydrate_race',
          kind: 'decision',
          title: 'hydrationracefixture',
          content: 'hydrationracefixture: keep the response contract stable.',
          paths: [],
        }),
      );
      const getContext = service.getContext.bind(service);
      vi.spyOn(service, 'getContext').mockImplementation(async (principal, input) => {
        const result = await getContext(principal, input);
        if (mode === 'membership')
          await f.owner.query('DELETE FROM app.memberships WHERE project_id=$1 AND subject_id=$2', [
            f.project,
            f.subject,
          ]);
        else
          await f.owner.query('UPDATE app.record_versions SET content=$2 WHERE record_id=$1', [
            r.id,
            newToken(),
          ]);
        return result;
      });
      await expect(
        service.contextHook(
          p,
          contextHookSchema.parse({
            event: 'prompt',
            harness: 'codex',
            client_session_id: randomUUID(),
            prompt: '`hydrationracefixture` implementation',
            checkpoint_version: 4,
            automatic_capture: true,
          }),
        ),
      ).rejects.toBeDefined();
    } finally {
      await f.db.close();
    }
  },
);
