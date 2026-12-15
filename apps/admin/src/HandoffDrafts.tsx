import { useEffect, useState } from 'react';
import { Icon } from './Icons';

type Draft = {
  id: string;
  digest: string;
  body: string;
  sender: string;
  recipient: string;
  destination: string;
  reply_to: string | null;
};

export default function HandoffDrafts() {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [confirmed, setConfirmed] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');

  useEffect(() => {
    const load = async () => {
      const response = await fetch('/admin/handoff-drafts', { cache: 'no-store' });
      if (response.ok) setDrafts((await response.json()).drafts);
    };
    const refresh = () => void load().catch(() => undefined);
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const send = async (draft: Draft) => {
    setBusy(true);
    setStatus('');
    try {
      const response = await fetch('/admin/handoff-drafts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: draft.id,
          digest: draft.digest,
          verified_coordination_only: true,
        }),
      });
      if (!response.ok) throw Error();
      setDrafts((current) => current.filter((item) => item.id !== draft.id));
      setConfirmed('');
      setStatus(`Queued for ${draft.recipient}.`);
    } catch {
      setStatus('This draft could not be sent. Review the current draft before trying again.');
    } finally {
      setBusy(false);
    }
  };

  if (!drafts.length && !status) return null;
  return (
    <section className="table-panel credential-secret" aria-label="Teammate handoff drafts">
      <h2>Teammate handoff drafts</h2>
      {drafts.map((draft) => (
        <article key={draft.id}>
          <p>
            <strong className="flow-label">
              {draft.sender} <Icon name="arrow" size={15} /> {draft.recipient}
            </strong>{' '}
            · {draft.destination}
          </p>
          <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{draft.body}</p>
          {draft.reply_to && <p>Reply to an existing handoff</p>}
          <div className="credential-actions">
            <label>
              <input
                type="checkbox"
                checked={confirmed === draft.id}
                onChange={(event) => setConfirmed(event.target.checked ? draft.id : '')}
              />
              I verified this note is coordination text approved for this teammate and contains no
              source material.
            </label>
            <button disabled={busy || confirmed !== draft.id} onClick={() => void send(draft)}>
              Approve and send
            </button>
          </div>
        </article>
      ))}
      <p role="status">{status}</p>
    </section>
  );
}
