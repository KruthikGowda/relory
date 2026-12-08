import type { Activity, Snapshot } from './types.js';
export function runWindowModel(data: Snapshot, project: string) {
  const runs = (data.observations?.runs ?? []).filter((r) => !project || r.project_id === project);
  const inWindow = (session: string, scope: string, time: string) =>
    runs.some(
      (r) =>
        r.credential_id === session &&
        r.project_id === scope &&
        Date.parse(time) >= Date.parse(r.started_at) &&
        (!r.finished_at || Date.parse(time) <= Date.parse(r.finished_at)),
    );
  const events = data.events.filter((e) => inWindow(e.session_id, e.project_id, e.created_at));
  const leases = (data.work_leases ?? []).filter(
    (l) => l.created_at && inWindow(l.session_id, l.project_id, l.created_at),
  );
  const receiptKey = (record: Activity['records'][number]) =>
    `${record.provider_project_id}:${record.id}:${record.version}`;
  const publications = new Map<string, Activity[]>();
  for (const event of events)
    if (event.outcome === 'ok' && ['complete_task', 'propose_context'].includes(event.operation))
      for (const record of event.records) {
        const key = receiptKey(record);
        const list = publications.get(key) ?? [];
        list.push(event);
        publications.set(key, list);
      }
  const transfers = new Map<
    string,
    {
      id: string;
      record_id: string;
      version: number;
      project_id: string;
      from: string;
      to: string;
      deliveries: number;
    }
  >();
  for (const event of events)
    if (
      event.outcome === 'ok' &&
      [
        'get_context',
        'read_context',
        'search_context',
        'context_hook.prompt',
        'context_hook.before_edit',
      ].includes(event.operation)
    )
      for (const record of event.records) {
        const publisher = publications
          .get(receiptKey(record))
          ?.filter((p) => Date.parse(p.created_at) <= Date.parse(event.created_at))
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
        if (!publisher || publisher.session_id === event.session_id) continue;
        const id = `${receiptKey(record)}:${publisher.session_id}:${event.session_id}`;
        const old = transfers.get(id);
        transfers.set(id, {
          id,
          record_id: record.id,
          version: record.version,
          project_id: event.project_id,
          from: publisher.session_id,
          to: event.session_id,
          deliveries: (old?.deliveries ?? 0) + 1,
        });
      }
  return { runs, events, leases, transfers: [...transfers.values()] };
}
