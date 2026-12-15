import { useEffect, useRef, useState } from 'react';
import { Bell, CheckCircle2 } from 'lucide-react';
import { Icon } from './Icons';
import { notifications, type Notice } from './notifications';
import type { Snapshot } from './types';
import { workspaceHref } from './workspace-route';

export function Notifications({
  data,
  stale,
  paused,
  onOpen,
}: {
  data: Snapshot;
  stale: boolean;
  paused: boolean;
  onOpen: (notice: Notice) => void;
}) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const items = notifications(data);
  const count = items.length;
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('focusin', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('focusin', close);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  return (
    <div className="notice-center" ref={container}>
      <button
        type="button"
        className="secondary notice-toggle"
        ref={trigger}
        aria-label={'Notifications, ' + count + ' categories'}
        aria-expanded={open}
        aria-controls={open ? 'notice-panel' : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <Bell size={17} aria-hidden="true" />
        <span className="notice-label">Notifications</span>
        {count > 0 && <span className="notice-badge">{count}</span>}
      </button>
      {open && (
        <section id="notice-panel" className="notice-panel" aria-label="Workspace notifications">
          <div className="notice-head">
            <div>
              <h2>Notifications</h2>
              <small>All projects · Latest snapshot</small>
            </div>
            <button
              type="button"
              className="quiet"
              aria-label="Close notifications"
              onClick={() => {
                setOpen(false);
                trigger.current?.focus();
              }}
            >
              <Icon name="close" size={17} />
            </button>
          </div>
          {(stale || paused || !data.review_counts) && (
            <p className="notice-warning">
              {stale
                ? 'Snapshot is out of date. Refresh before acting.'
                : paused
                  ? 'Automatic updates are paused.'
                  : 'Review counts are unavailable.'}
            </p>
          )}
          {!count && (
            <div className="notice-empty">
              <CheckCircle2 size={20} aria-hidden="true" />
              No alerts in this snapshot.
            </div>
          )}
          {(['review', 'attention'] as const).map((priority) => {
            const group = items.filter((item) => item.priority === priority);
            return group.length ? (
              <div className="notice-group" key={priority}>
                <h3>{priority === 'review' ? 'Needs review' : 'Watch list'}</h3>
                {group.map((item) => (
                  <a
                    href={workspaceHref(item.view)}
                    key={item.view}
                    onClick={(event) => {
                      if (
                        event.metaKey ||
                        event.ctrlKey ||
                        event.altKey ||
                        event.shiftKey ||
                        event.button !== 0
                      )
                        return;
                      event.preventDefault();
                      setOpen(false);
                      onOpen(item);
                    }}
                  >
                    <span>
                      <strong>{item.heading}</strong>
                      <small>{item.detail}</small>
                    </span>
                    <span className="notice-count">{item.count.toLocaleString()}</span>
                    <Icon name="arrow" size={15} />
                  </a>
                ))}
              </div>
            ) : null;
          })}
        </section>
      )}
    </div>
  );
}
