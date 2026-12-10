import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { AppState, CalEvent, Captured, ProposedBlock, ScheduleProposal, Task } from '../shared/types';
import { Calendar } from './Calendar';
import { EventDialog, ProjectsDialog, SettingsDialog, TaskDialog, type EventDraft } from './Dialogs';
import { projectMap } from './projects';
import { Tasks } from './Tasks';
import { Today } from './Today';
import { Inbox } from './Inbox';
import { Insights } from './Insights';
import { addDays, api, ApiError, fmtDay, fmtDuration, fmtMonth, fmtTime, fmtWhen, sameMonth, setZone, startOfDay, startOfWeek } from './util';

function useDayCount(): number {
  const read = () => (window.innerWidth < 760 ? 1 : window.innerWidth < 1180 ? 3 : 7);
  const [n, setN] = useState(read);
  useEffect(() => {
    const on = () => setN(read());
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return n;
}

function describe(c: Captured, projectName?: string): string {
  const where = c.newProject ? ` in new project #${c.newProject}` : projectName ? ` in ${projectName}` : '';
  if (c.kind === 'event') return `Event "${c.title}"${where} ${fmtWhen(c.startAt!)} to ${fmtTime(c.endAt!)}`;
  if (c.waitingOn) return `Waiting on ${c.waitingOn}: "${c.title}"${where}, follow up ${fmtWhen(c.followUpAt!)}`;
  const parts = [`Task "${c.title}"${where}`];
  if (c.dueAt) parts.push(`due ${fmtWhen(c.dueAt)}`);
  if (c.estimateMin) parts.push(fmtDuration(c.estimateMin));
  if (c.priority !== 2) parts.push(c.priority === 3 ? 'high priority' : 'low priority');
  if (c.recurrence) parts.push(`repeats ${c.recurrence.freq}`);
  if (c.showFrom) parts.push(`starts ${fmtWhen(c.showFrom, false)}`);
  if (c.suggestedEstimateMin) parts.push(`about ${fmtDuration(c.suggestedEstimateMin)} (from past ones)`);
  const text = parts.join(', ');
  return c.didYouMean ? `${text}. No project #${c.newProject}: did you mean #${c.didYouMean}?` : text;
}

export function App() {
  const [auth, setAuth] = useState<'checking' | 'in' | 'out'>('checking');
  const [loginRequired, setLoginRequired] = useState(false);
  const [mcpUrl, setMcpUrl] = useState<string | null>(null);
  const [state, setState] = useState<AppState | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const [anchor, setAnchor] = useState(() => startOfDay(new Date()));
  const [pane, setPane] = useState<'calendar' | 'tasks'>('calendar');
  const [litTaskId, setLitTaskId] = useState<string | null>(null);
  // range: the days ahead Plan used, for its picker; other proposals (make room, today) have none.
  const [proposal, setProposal] = useState<(ScheduleProposal & { range?: number }) | null>(null);
  const [taskOpen, setTaskOpen] = useState<Task | null>(null);
  const [eventOpen, setEventOpen] = useState<EventDraft | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [view, setView] = useState<'plan' | 'today' | 'inbox' | 'insights'>('plan');
  /** A thread to open in the Inbox (a task's "Open email"). */
  const [focusThread, setFocusThread] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const days = useDayCount();

  const fail = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 401) return setAuth('out');
    setNotice({ text: (err as Error).message, bad: true });
  }, []);

  const reload = useCallback(async () => {
    try {
      const next = await api<AppState>('GET', '/state');
      // First visit: adopt the browser's timezone so working hours mean what the user expects.
      if (!next.settings.timezoneConfirmed) {
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        next.settings = await api('PUT', '/settings', { timezone, timezoneConfirmed: true });
      }
      setState(next);
    } catch (err) {
      fail(err);
    }
  }, [fail]);

  useEffect(() => {
    api('GET', '/me')
      .then((me) => {
        setLoginRequired(me.loginRequired);
        setMcpUrl(me.mcpUrl ?? null);
        setAuth(me.signedIn ? 'in' : 'out');
      })
      .catch(fail);
  }, [fail]);

  useEffect(() => {
    if (auth !== 'in') return;
    void reload();
    // Agents change things behind the page's back, so keep it fresh.
    const t = setInterval(() => document.visibilityState === 'visible' && void reload(), 30_000);
    const onFocus = () => void reload();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(t);
      window.removeEventListener('focus', onFocus);
    };
  }, [auth, reload]);

  useEffect(() => {
    if (!notice || notice.bad) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice]);

  /** Run a change, then refresh. */
  const act = useCallback(
    async (fn: () => Promise<unknown>, done?: string) => {
      setBusy(true);
      try {
        await fn();
        await reload();
        if (done) setNotice({ text: done });
      } catch (err) {
        fail(err);
      } finally {
        setBusy(false);
      }
    },
    [reload, fail],
  );
  /** Same, but lets a dialog show the error itself. */
  const actStrict = async (fn: () => Promise<unknown>) => {
    await fn();
    await reload();
  };

  // Dates are shown in Planner's timezone; set it before anything below is worked out.
  if (state) setZone(state.settings.timezone);
  const zone = state?.settings.timezone;
  const start = useMemo(() => (days === 7 ? startOfWeek(anchor) : startOfDay(anchor)), [days, anchor, zone]);
  const projects = useMemo(() => projectMap(state?.projects ?? []), [state?.projects]);
  const show = (date: string | Date) => {
    setAnchor(startOfDay(new Date(date)));
    setPane('calendar');
  };

  /** How far ahead Plan plans: days from the start of today (1 = today). Kept in this browser. */
  const [planDays, setPlanDays] = useState(() => Number(localStorage.getItem('planDays')) || 3);
  const plan = (days = planDays) =>
    act(async () => {
      setPlanDays(days);
      localStorage.setItem('planDays', String(days));
      const until = addDays(startOfDay(new Date()), days).toISOString();
      const p = await api<ScheduleProposal>('POST', '/schedule/propose', { until });
      if (!p.blocks.length) {
        setProposal(null);
        setNotice({
          text: p.unscheduled.length
            ? `No free working time ${days === 1 ? 'left today' : `in the next ${days} days`} for ${p.unscheduled.length} task${p.unscheduled.length > 1 ? 's' : ''} due by then. Free up time or widen your working hours in Settings.`
            : p.deferred
              ? `No free working time ${days === 1 ? 'left today' : `in the next ${days} days`}.`
              : 'Every open task already has time on the calendar.',
          bad: p.unscheduled.length > 0,
        });
        return;
      }
      setProposal({ ...p, range: days });
      show(p.blocks[0].startAt);
    });

  /** Time today for open tasks, as a proposal to review. */
  const planToday = () =>
    act(async () => {
      const p = await api<ScheduleProposal>('POST', '/schedule/propose');
      const tomorrow = addDays(startOfDay(new Date()), 1).getTime();
      const today = p.blocks.filter((b) => Date.parse(b.startAt) < tomorrow);
      if (!today.length) {
        setNotice({ text: p.blocks.length ? `No free working time left today. The next is ${fmtWhen(p.blocks[0].startAt)}.` : 'Nothing to plan.' });
        return;
      }
      setProposal({ ...p, blocks: today });
      setView('plan');
      show(today[0].startAt);
    });

  /** New time for an urgent task, moving less urgent blocks: shown as a proposal first. */
  const makeRoom = (taskId: string) =>
    act(async () => {
      const p = await api<ScheduleProposal>('POST', '/schedule/make-room', { taskId });
      if (!p.blocks.length) {
        setNotice({ text: p.warnings?.[0] ?? 'Even moving other blocks, there is no room before it’s due.', bad: true });
        return;
      }
      setProposal(p);
      setView('plan');
      show(p.blocks[0].startAt);
    });

  const book = () =>
    act(async () => {
      const n = proposal!.blocks.length;
      await api('POST', '/schedule/apply', { blocks: proposal!.blocks, release: proposal!.release?.map((r) => r.eventId) });
      setProposal(null);
      setNotice({ text: `Booked ${n} block${n > 1 ? 's' : ''}.` });
    });

  /** How a task block went. Missed work comes back as proposed blocks to book. */
  const markBlock = async (id: string, outcome: 'done' | 'missed' | 'clear') => {
    const r = await api<{ replan: ScheduleProposal | null }>('POST', `/events/${id}/outcome`, { outcome, finish: outcome === 'done' });
    if (r.replan?.blocks.length) {
      setProposal(r.replan);
      setNotice({ text: 'Marked missed. New time is proposed on the calendar: book it, or drop the blocks you don’t want.' });
    }
  };

  const dropProposal = (p: ProposedBlock) =>
    setProposal((cur) => {
      if (!cur) return cur;
      const blocks = cur.blocks.filter((b) => b !== p);
      return blocks.length ? { ...cur, blocks } : null;
    });

  if (auth === 'checking') return null;
  if (auth === 'out') return <Login onDone={() => setAuth('in')} />;
  if (!state) return <p className="loading">Loading your week…</p>;

  const end = addDays(start, days - 1);
  const rangeLabel = days === 1 ? fmtDay(start) : sameMonth(start, end) ? fmtMonth(start) : `${fmtDay(start)} to ${fmtDay(end)}`;
  const lateCount = proposal?.blocks.filter((b) => b.late).length ?? 0;

  return (
    <div className="app">
      <header className="top">
        <h1>Planner</h1>
        <Capture
          projectName={(id) => projects.get(id)?.name}
          onCaptured={(text) => {
            setNotice({ text });
            void reload();
          }}
          onShow={show}
          onError={fail}
        />
        <button className="btn btn-plan" onClick={() => plan()} disabled={busy}>
          Plan my tasks
        </button>
        <button className="btn" onClick={() => setProjectsOpen(true)}>
          Projects
        </button>
        <button className="icon-btn" onClick={() => setSettingsOpen(true)} aria-label="Settings" title="Settings">
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
            <path fill="currentColor" d="M3 5h8v2H3zm11 0h3v2h-3zM11 3.5h2v5h-2zM3 13h3v2H3zm6 0h8v2H9zm-3-1.500h2v5H6z" />
          </svg>
        </button>
      </header>

      {notice && (
        <div className={`notice${notice.bad ? ' is-bad' : ''}`} role="status">
          <span>{notice.text}</span>
          <button className="icon-btn" onClick={() => setNotice(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}
      {state.google.error && !notice && (
        <div className="notice is-bad" role="status">
          <span>Google Calendar is out of sync: {state.google.error}</span>
          <button className="btn" onClick={() => act(() => api('POST', '/google/sync'), 'Synced with Google Calendar.')}>
            Sync again
          </button>
        </div>
      )}

      {proposal && (
        <div className="proposal" role="region" aria-label="Proposed schedule">
          <p>
            <b>
              {proposal.blocks.length} block{proposal.blocks.length > 1 ? 's' : ''} proposed
            </b>
            , shown dashed on the calendar.
            {lateCount > 0 && ` ${lateCount} would finish after the task is due.`}
            {proposal.unscheduled.length > 0 && ` ${proposal.unscheduled.length} task${proposal.unscheduled.length > 1 ? 's' : ''} did not fit.`}
            {proposal.release?.length ? ` Moves ${proposal.release.map((r) => `“${r.title}”`).join(', ')} to new times.` : ''}
            {proposal.unscheduled.filter((u) => u.reason).map((u) => ` ${u.reason}`).join('')}
            {proposal.warnings?.map((w) => ` ${w}`).join('')}
            {proposal.deferred ? ` ${proposal.deferred} more task${proposal.deferred > 1 ? 's aren\'t' : ' isn\'t'} due yet and can wait.` : ''}
            {' '}Nothing is booked until you book it.
          </p>
          {proposal.range !== undefined && (
            <select aria-label="Plan ahead" value={proposal.range} disabled={busy} onChange={(e) => plan(Number(e.target.value))}>
              <option value={1}>Today</option>
              <option value={3}>Next 3 days</option>
              <option value={7}>This week</option>
            </select>
          )}
          <button className="btn" onClick={() => setProposal(null)} title="Remove the suggestions. Your tasks stay as they are.">
            Cancel
          </button>
          <button className="btn btn-primary" onClick={book} disabled={busy}>
            Book these blocks
          </button>
        </div>
      )}

      <nav className="views" aria-label="Section">
        {(['plan', 'today', 'inbox', 'insights'] as const).map((v) => (
          <button key={v} className={view === v ? 'is-on' : ''} aria-current={view === v ? 'page' : undefined} onClick={() => setView(v)}>
            {v === 'plan' ? 'Plan' : v === 'today' ? 'Today' : v === 'inbox' ? 'Inbox' : 'Insights'}
          </button>
        ))}
      </nav>

      {view === 'today' && (
        <Today
          state={state}
          projects={projects}
          onMark={(b, outcome, finish) => act(() => api('POST', `/events/${b.id}/outcome`, { outcome, finish }).then((r: any) => r.replan?.blocks.length && setProposal(r.replan)))}
          onExtend={(b) => act(() => api('PATCH', `/events/${b.id}`, { endAt: new Date(Date.parse(b.endAt) + 15 * 60_000).toISOString() }))}
          onToggleTask={(t) => act(() => api('PATCH', `/tasks/${t.id}`, { status: 'done' }))}
          onOpenTask={setTaskOpen}
          onOpenEvent={setEventOpen}
          onPlanToday={planToday}
        />
      )}
      {view === 'inbox' && (
        <Inbox
          gmail={state.gmail}
          projects={state.projects}
          tasks={state.tasks}
          focusThread={focusThread}
          onOpenTask={setTaskOpen}
          onChanged={() => void reload()}
          onError={fail}
        />
      )}
      {view === 'insights' && <Insights onError={fail} />}

      {view === 'plan' && (
      <>
      <nav className="panes" aria-label="View">
        <button className={pane === 'calendar' ? 'is-on' : ''} onClick={() => setPane('calendar')}>
          Calendar
        </button>
        <button className={pane === 'tasks' ? 'is-on' : ''} onClick={() => setPane('tasks')}>
          Tasks ({state.tasks.filter((t) => t.status === 'todo').length})
        </button>
      </nav>

      <main className={`main show-${pane}`}>
        <Tasks
          tasks={state.tasks}
          events={state.events}
          projects={projects}
          litTaskId={litTaskId}
          onHoverTask={setLitTaskId}
          onToggle={(t) => act(() => api('PATCH', `/tasks/${t.id}`, { status: t.status === 'todo' ? 'done' : 'todo' }))}
          onOpen={setTaskOpen}
          onShowBlock={(e) => show(e.startAt)}
        />

        <section className="cal-wrap" aria-label="Calendar">
          <div className="cal-bar">
            <div className="cal-nav">
              <button className="btn" onClick={() => setAnchor(startOfDay(new Date()))}>
                Today
              </button>
              <button className="icon-btn" onClick={() => setAnchor(addDays(start, -days))} aria-label="Earlier">
                ‹
              </button>
              <button className="icon-btn" onClick={() => setAnchor(addDays(start, days))} aria-label="Later">
                ›
              </button>
            </div>
            <h2>{rangeLabel}</h2>
            <span className="sync">
              {state.google.connected
                ? `Google Calendar synced ${state.google.lastSyncAt ? fmtWhen(state.google.lastSyncAt) : 'never'}`
                : 'Google Calendar not connected'}
            </span>
          </div>
          <Calendar
            start={start}
            days={days}
            events={state.events}
            proposals={proposal?.blocks ?? []}
            settings={state.settings}
            projects={projects}
            litTaskId={litTaskId}
            onHoverTask={setLitTaskId}
            onOpenEvent={setEventOpen}
            onToggleBlockDone={(e) => act(() => markBlock(e.id, e.outcome === 'done' ? 'clear' : 'done'))}
            onResizeEvent={(id, at, minutes) =>
              act(() => api('PATCH', `/events/${id}`, { startAt: at.toISOString(), endAt: new Date(at.getTime() + minutes * 60_000).toISOString() }))
            }
            onNewEvent={(at) =>
              setEventOpen({ title: '', notes: '', startAt: at.toISOString(), endAt: new Date(at.getTime() + 3600_000).toISOString(), taskId: null, source: 'local', allDay: false })
            }
            onMoveEvent={(id, at, minutes) =>
              act(() => api('PATCH', `/events/${id}`, { startAt: at.toISOString(), endAt: new Date(at.getTime() + minutes * 60_000).toISOString() }))
            }
            onDropTask={(taskId, at, minutes) =>
              act(() =>
                api('POST', '/schedule/apply', { blocks: [{ taskId, startAt: at.toISOString(), endAt: new Date(at.getTime() + minutes * 60_000).toISOString() }] }),
              )
            }
            onDropProposal={dropProposal}
          />
        </section>
      </main>
      </>
      )}

      {taskOpen && (
        <TaskDialog
          task={taskOpen}
          projects={state.projects}
          onOpenEmail={(threadId) => {
            setTaskOpen(null);
            setFocusThread(threadId);
            setView('inbox');
          }}
          onKeepEmail={async (threadId) => {
            await actStrict(() => api('POST', `/inbox/threads/${threadId}/keep`));
            setTaskOpen(null);
          }}
          onClose={() => setTaskOpen(null)}
          onSave={async (patch) => {
            await actStrict(() => api('PATCH', `/tasks/${taskOpen.id}`, patch));
            setTaskOpen(null);
          }}
          onDelete={async () => {
            await actStrict(() => api('DELETE', `/tasks/${taskOpen.id}`));
            setTaskOpen(null);
          }}
          onSchedule={async () => {
            setTaskOpen(null);
            await plan();
          }}
          tasks={state.tasks}
          onMakeRoom={async () => {
            const id = taskOpen.id;
            setTaskOpen(null);
            await makeRoom(id);
          }}
        />
      )}

      {eventOpen && (
        <EventDialog
          event={eventOpen}
          onClose={() => setEventOpen(null)}
          onSave={async (patch) => {
            await actStrict(() => (eventOpen.id ? api('PATCH', `/events/${eventOpen.id}`, eventOpen.allDay ? { title: patch.title, notes: patch.notes } : patch) : api('POST', '/events', patch)));
            setEventOpen(null);
          }}
          onDelete={async (span) => {
            await actStrict(() => api('DELETE', `/events/${eventOpen.id}${span === 'future' ? '?span=future' : ''}`));
            setEventOpen(null);
          }}
          onMark={async (outcome) => {
            await actStrict(() => markBlock(eventOpen.id!, outcome));
            setEventOpen(null);
          }}
          onIgnore={async (scope, ignore) => {
            await actStrict(() => api('POST', `/events/${eventOpen.id}/ignore`, { scope, ignore }));
            setEventOpen(null);
          }}
          onFree={async (scope, free) => {
            await actStrict(() => api('POST', `/events/${eventOpen.id}/free`, { scope, free }));
            setEventOpen(null);
          }}
        />
      )}

      {projectsOpen && (
        <ProjectsDialog
          projects={state.projects}
          onClose={() => setProjectsOpen(false)}
          onSave={({ id, ...fields }) => actStrict(() => (id ? api('PATCH', `/projects/${id}`, fields) : api('POST', '/projects', { ...fields, tag: fields.tag || undefined })))}
          onRemove={(id) => actStrict(() => api('DELETE', `/projects/${id}`))}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          settings={state.settings}
          google={state.google}
          gmail={state.gmail}
          canSignOut={loginRequired}
          mcpUrl={mcpUrl}
          onClose={() => setSettingsOpen(false)}
          onSave={async (patch) => {
            await actStrict(() => api('PUT', '/settings', patch));
            setSettingsOpen(false);
          }}
          onSync={() => actStrict(() => api('POST', '/google/sync'))}
          onDisconnect={() => actStrict(() => api('POST', '/google/disconnect'))}
          onCheckReplies={() => actStrict(() => api('POST', '/gmail/check'))}
          onDisconnectGmail={() => actStrict(() => api('POST', '/gmail/disconnect'))}
          onSignOut={() => api('POST', '/logout').then(() => setAuth('out'))}
        />
      )}
    </div>
  );
}

function Capture(props: {
  projectName: (id: string) => string | undefined;
  onCaptured: (summary: string) => void;
  onShow: (date: string) => void;
  onError: (e: unknown) => void;
}) {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<Captured | null>(null);
  const [busy, setBusy] = useState(false);
  /** The line a mistyped-looking #tag was refused for: Add again makes the new project. */
  const [confirmNew, setConfirmNew] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const value = text.trim();
    if (!value) return setPreview(null);
    let stale = false;
    const t = setTimeout(() => {
      api('POST', '/capture', { text: value, preview: true })
        .then((r) => !stale && setPreview(r.parsed))
        .catch(() => {});
    }, 180);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [text]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = /INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement).tagName);
      if (e.key === '/' && !typing && !document.querySelector('dialog[open]')) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      const r = await api('POST', '/capture', { text: value, ...(confirmNew === value ? { createProject: true } : {}) });
      setConfirmNew(null);
      setText('');
      setPreview(null);
      props.onCaptured(`Added: ${describe(r.parsed, r.parsed.projectId ? props.projectName(r.parsed.projectId) : undefined)}.`);
      if (r.event) props.onShow(r.event.startAt);
    } catch (err) {
      if (/Did you mean/.test((err as Error).message)) {
        setConfirmNew(value);
        props.onError(new Error(`${(err as Error).message.split(' Fix the tag')[0]} Fix the tag, or press Add again to make a new project.`));
      } else {
        props.onError(err);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="capture" onSubmit={submit}>
      <input
        ref={input}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Add a task or event, like “Draft proposal by Friday 2h #work” or “@Sam send invoice Fri”"
        aria-label="Add a task or event"
        aria-describedby="capture-preview"
        autoComplete="off"
      />
      <button className="btn btn-primary" disabled={busy || !text.trim()}>
        Add
      </button>
      <p id="capture-preview" className="capture-preview" aria-live="polite">
        {preview ? describe(preview, preview.projectId ? props.projectName(preview.projectId) : undefined) : ''}
      </p>
    </form>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api('POST', '/login', { password });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <form className="login" onSubmit={submit}>
      <h1>Planner</h1>
      <label>
        Password
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus required autoComplete="current-password" />
      </label>
      {error && <p className="form-error">{error}</p>}
      <button className="btn btn-primary">Sign in</button>
    </form>
  );
}
