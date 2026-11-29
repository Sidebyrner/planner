import { useEffect, useState } from 'react';
import type { GmailStatus, InboxConversation, InboxPerson } from '../shared/types';
import { api, fmtWhen } from './util';

/** Gmail's Primary inbox by person, like the apps: read, reply, archive, or turn a thread into a task. */
export function Inbox({ gmail, onChanged, onError }: { gmail: GmailStatus; onChanged: () => void; onError: (e: unknown) => void }) {
  const [people, setPeople] = useState<InboxPerson[] | null>(null);
  const [open, setOpen] = useState<{ person: InboxPerson; threadId: string } | null>(null);
  const [thread, setThread] = useState<InboxConversation | null>(null);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => api<{ people: InboxPerson[] }>('GET', '/inbox').then((r) => setPeople(r.people)).catch(onError);
  useEffect(() => {
    if (gmail.connected) void load();
  }, [gmail.connected]);
  useEffect(() => {
    if (!open) return;
    setThread(null);
    api<InboxConversation>('GET', `/inbox/threads/${open.threadId}`).then(setThread).catch(onError);
    void api('POST', `/inbox/threads/${open.threadId}/read`).catch(() => {});
  }, [open?.threadId]);

  if (!gmail.configured) return <p className="empty">Gmail isn't set up on this server (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET).</p>;
  if (!gmail.connected) {
    return (
      <div className="empty">
        <p>Connect Gmail to see your Primary inbox by person, reply, and turn email into tasks.</p>
        <a className="btn btn-primary" href="/api/gmail/connect">
          Connect Gmail
        </a>
      </div>
    );
  }

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="inbox" aria-label="Inbox">
      <div className="inbox-people">
        {!gmail.canReply && (
          <p className="hint">
            Connected read-only. <a href="/api/gmail/connect">Reconnect Gmail</a> to reply and archive from here.
          </p>
        )}
        {people === null ? (
          <p className="hint">Loading your inbox…</p>
        ) : people.length === 0 ? (
          <p className="empty">Inbox clear: no email in the last 30 days.</p>
        ) : (
          <ul>
            {people.map((p) => (
              <li key={p.email}>
                <button className={`person${open?.person.email === p.email ? ' is-on' : ''}`} onClick={() => setOpen({ person: p, threadId: p.threads[0].id })}>
                  <b>{p.name}</b>
                  {p.unread > 0 && <span className="badge">{p.unread}</span>}
                  {p.taskIds.length > 0 && <span className="badge is-waiting">waiting</span>}
                  <small>{p.threads[0]?.subject} · {fmtWhen(p.lastAt)}</small>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="inbox-thread">
        {!open ? (
          <p className="empty">Pick someone to read their email.</p>
        ) : (
          <>
            {open.person.threads.length > 1 && (
              <select value={open.threadId} onChange={(e) => setOpen({ ...open, threadId: e.target.value })}>
                {open.person.threads.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.subject}
                  </option>
                ))}
              </select>
            )}
            {!thread ? (
              <p className="hint">Loading…</p>
            ) : (
              <>
                <h3>{thread.subject}</h3>
                <ol className="messages">
                  {thread.messages.map((m) => (
                    <li key={m.id} className={m.fromMe ? 'from-me' : ''}>
                      <small>
                        {m.fromMe ? 'You' : m.from.name} · {fmtWhen(m.at)}
                      </small>
                      <p>{m.text}</p>
                    </li>
                  ))}
                </ol>
                <div className="row-btns">
                  <button className="btn" disabled={busy} onClick={() => run(() => api('POST', `/inbox/threads/${thread.id}/task`, { kind: 'task' }))}>
                    Make a task
                  </button>
                  <button className="btn" disabled={busy} onClick={() => run(() => api('POST', `/inbox/threads/${thread.id}/task`, { kind: 'followup' }))}>
                    Wait for a reply
                  </button>
                  {gmail.canReply && (
                    <button
                      className="btn"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await api('POST', `/inbox/threads/${thread.id}/archive`);
                          setOpen(null);
                          await load();
                        })
                      }
                    >
                      Archive
                    </button>
                  )}
                </div>
                {gmail.canReply && (
                  <form
                    className="reply"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!reply.trim()) return;
                      void run(async () => {
                        setThread(await api('POST', `/inbox/threads/${thread.id}/reply`, { text: reply }));
                        setReply('');
                      });
                    }}
                  >
                    <textarea rows={3} value={reply} placeholder={`Reply to ${open.person.name}`} onChange={(e) => setReply(e.target.value)} />
                    <button className="btn btn-primary" disabled={busy || !reply.trim()}>
                      Send
                    </button>
                  </form>
                )}
              </>
            )}
          </>
        )}
      </div>
    </section>
  );
}
