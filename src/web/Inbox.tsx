import { useEffect, useState } from 'react';
import type { GmailStatus, InboxConversation, InboxPerson, Project, ScheduleProposal, Task } from '../shared/types';
import { EmailTaskDialog, type EmailTaskInput } from './Dialogs';
import { api, fmtWhen } from './util';

/** Gmail's Primary inbox by person, like the apps: read, reply, archive, or turn a thread into a task. */
export function Inbox({
  gmail,
  projects,
  tasks,
  focusThread,
  onOpenTask,
  onChanged,
  onError,
}: {
  gmail: GmailStatus;
  projects: Project[];
  tasks: Task[];
  /** Open this thread when the inbox loads (from a task's "Open email"). */
  focusThread?: string | null;
  onOpenTask: (t: Task) => void;
  onChanged: () => void;
  onError: (e: unknown) => void;
}) {
  const [people, setPeople] = useState<InboxPerson[] | null>(null);
  const [open, setOpen] = useState<{ person: InboxPerson; threadId: string } | null>(null);
  const [making, setMaking] = useState(false);
  const [thread, setThread] = useState<InboxConversation | null>(null);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => api<{ people: InboxPerson[] }>('GET', '/inbox').then((r) => setPeople(r.people)).catch(onError);
  useEffect(() => {
    if (gmail.connected) void load();
  }, [gmail.connected]);
  // From a task's "Open email": open that thread once the list is in.
  useEffect(() => {
    if (!focusThread || !people) return;
    const person = people.find((p) => p.threads.some((t) => t.id === focusThread));
    if (person) setOpen({ person, threadId: focusThread });
    else window.open(`https://mail.google.com/mail/#all/${focusThread}`, '_blank', 'noreferrer');
  }, [focusThread, people]);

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

  // The thread open now, as the list has it (star, linked task).
  const current = open ? people?.flatMap((p) => p.threads).find((t) => t.id === open.threadId) : undefined;
  const linked = current?.taskId ? tasks.find((t) => t.id === current.taskId) : undefined;

  const makeTask = async (input: EmailTaskInput) => {
    const { book, ...fields } = input;
    const task = await api<Task>('POST', `/inbox/threads/${open!.threadId}/task`, fields);
    if (book) {
      const p = await api<ScheduleProposal>('POST', '/schedule/propose', { taskIds: [task.id] });
      if (p.blocks.length) await api('POST', '/schedule/apply', { blocks: p.blocks });
    }
    setMaking(false);
    await load();
    onChanged();
  };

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
                  {p.threads.some((t) => t.flagged) && <span className="star" aria-label="Starred">★</span>}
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
                <div className="thread-head">
                  <h3>{thread.subject}</h3>
                  {gmail.canReply && current && (
                    <button
                      className={`icon-btn star-btn${current.flagged ? ' is-on' : ''}`}
                      aria-label={current.flagged ? 'Unstar' : 'Star (makes it a task)'}
                      title={current.flagged ? 'Unstar' : 'Star: Planner makes it a task'}
                      disabled={busy}
                      onClick={() => run(async () => {
                        await api('POST', `/inbox/threads/${thread.id}/flag`, { flagged: !current.flagged });
                        await load();
                      })}
                    >
                      {current.flagged ? '★' : '☆'}
                    </button>
                  )}
                </div>
                {linked && (
                  <p className="task-chip">
                    Task: <button className="link-title" onClick={() => onOpenTask(linked)}>{linked.title}</button>
                  </p>
                )}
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
                  <button className="btn btn-primary" disabled={busy} onClick={() => setMaking(true)}>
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
      {making && open && thread && (
        <EmailTaskDialog
          subject={thread.subject}
          from={open.person.name}
          projects={projects}
          onSave={makeTask}
          onClose={() => setMaking(false)}
        />
      )}
    </section>
  );
}
