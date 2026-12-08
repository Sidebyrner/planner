import QRCode from 'qrcode';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { checklistFromNotes } from '../shared/checklist';
import { occurrenceStart, PROJECT_COLORS, type CalEvent, type ChecklistItem, type GmailStatus, type GoogleStatus, type Project, type ProjectColor, type Recurrence, type Settings, type Task, type TimeWindow } from '../shared/types';
import { projectLabel, projectStyle } from './projects';
import { api, fmtWhen, fromLocalInput, toLocalInput } from './util';

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="modal"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <div className="modal-body">
        <header>
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

function useSubmit(action: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<void> = action) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void run();
  };
  return { busy, error, run, onSubmit };
}

// ---- task

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));

const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Repeat: never, daily, on chosen weekdays, or on a day of the month, every n of them. */
function RepeatFields({ value, onChange }: { value: Recurrence | null; onChange: (r: Recurrence | null) => void }) {
  const freq = value?.freq ?? '';
  const set = (patch: Partial<Recurrence>) => onChange({ ...(value ?? { freq: 'weekly' }), ...patch } as Recurrence);
  return (
    <div className="repeat">
      <div className="row">
        <label>
          Repeats
          <select
            value={freq}
            onChange={(e) => {
              const f = e.target.value as Recurrence['freq'] | '';
              onChange(f ? { freq: f, ...(value?.interval ? { interval: value.interval } : {}), ...(value?.leadTimeDays ? { leadTimeDays: value.leadTimeDays } : {}) } : null);
            }}
          >
            <option value="">Never</option>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="monthly">Monthly</option>
          </select>
        </label>
        {value && (
          <label>
            Every
            <input type="number" min={1} max={52} value={value.interval ?? 1} onChange={(e) => set({ interval: Number(e.target.value) > 1 ? Number(e.target.value) : undefined })} />
          </label>
        )}
        {value && (
          <label title="Keep the next one out of sight until this many days before it's due">
            Show days before
            <input type="number" min={0} max={60} value={value.leadTimeDays ?? 0} onChange={(e) => set({ leadTimeDays: Number(e.target.value) || undefined })} />
          </label>
        )}
      </div>
      {freq === 'weekly' && (
        <div className="weekdays" role="group" aria-label="On these days">
          {WEEKDAY_NAMES.map((d, i) => {
            const on = value?.byDay?.includes(i + 1) ?? false;
            return (
              <label key={d} className="inline">
                <input
                  type="checkbox"
                  checked={on}
                  onChange={() => {
                    const days = new Set(value?.byDay ?? []);
                    if (on) days.delete(i + 1);
                    else days.add(i + 1);
                    set({ byDay: days.size ? [...days].sort() : undefined });
                  }}
                />
                {d}
              </label>
            );
          })}
        </div>
      )}
      {freq === 'monthly' && (
        <label>
          On day of the month
          <input type="number" min={1} max={31} value={value?.byMonthDay?.[0] ?? ''} placeholder="Same as the due date" onChange={(e) => set({ byMonthDay: e.target.value ? [Number(e.target.value)] : undefined })} />
        </label>
      )}
    </div>
  );
}

/** What an email becomes: prefilled from it, changed as needed, optionally booked straight away. */
export interface EmailTaskInput {
  kind: 'task' | 'followup';
  title: string;
  notes?: string;
  dueAt?: string | null;
  estimateMin?: number;
  priority?: number;
  projectId?: string | null;
  book: boolean;
}

/** "Make a task" for an email thread. The email stays in the inbox; the task links back to it. */
export function EmailTaskDialog(props: {
  subject: string;
  from: string;
  projects: Project[];
  onSave: (input: EmailTaskInput) => Promise<void>;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(props.subject.replace(/^((re|fwd?|fw)\s*:\s*)+/i, '').trim() || `Email from ${props.from}`);
  const [projectId, setProjectId] = useState('');
  const [due, setDue] = useState('');
  const [estimateMin, setEstimate] = useState(30);
  const [priority, setPriority] = useState(2);
  const [notes, setNotes] = useState('');
  const [waiting, setWaiting] = useState(false);
  const [book, setBook] = useState(false);
  const { busy, error, onSubmit } = useSubmit(() =>
    props.onSave({
      kind: waiting ? 'followup' : 'task',
      title: title.trim(),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
      dueAt: due ? fromLocalInput(due) : null,
      estimateMin,
      priority,
      projectId: projectId || null,
      book: book && !waiting,
    }),
  );
  return (
    <Modal title="Make a task from this email" onClose={props.onClose}>
      <form onSubmit={onSubmit}>
        <p className="hint">From {props.from}. The email stays in your inbox, and the task links back to it.</p>
        <label>
          Task
          <input value={title} onChange={(e) => setTitle(e.target.value)} required autoFocus />
        </label>
        <div className="row">
          <label>
            Project
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">No project</option>
              {props.projects.filter((p) => !p.archived).map((p) => (
                <option key={p.id} value={p.id}>
                  {projectLabel(p)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Priority
            <select value={priority} onChange={(e) => setPriority(Number(e.target.value))}>
              <option value={3}>High</option>
              <option value={2}>Normal</option>
              <option value={1}>Low</option>
            </select>
          </label>
        </div>
        <div className="row">
          <label>
            Time needed (minutes)
            <input type="number" min={5} max={1440} step={5} value={estimateMin} onChange={(e) => setEstimate(Number(e.target.value))} />
          </label>
          <label>
            Due
            <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
          </label>
        </div>
        <label>
          Notes <small>(default: who sent it, when, and the start of the email)</small>
          <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </label>
        <label className="inline">
          <input type="checkbox" checked={waiting} onChange={(e) => setWaiting(e.target.checked)} />
          I'm waiting on them (a follow-up, not something to schedule)
        </label>
        {!waiting && (
          <label className="inline">
            <input type="checkbox" checked={book} onChange={(e) => setBook(e.target.checked)} />
            Book time for it now
          </label>
        )}
        {error && <p className="form-error">{error}</p>}
        <footer>
          <span className="spacer" />
          <button type="button" className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={busy || !title.trim()}>
            Make task
          </button>
        </footer>
      </form>
    </Modal>
  );
}

export function TaskDialog(props: {
  task: Task;
  projects: Project[];
  /** A task made from an email: show the thread. */
  onOpenEmail?: (threadId: string) => void;
  /** Worth keeping, not a task: unstar, file under the keep label, remove the task. */
  onKeepEmail?: (threadId: string) => Promise<void>;
  /** Other open tasks, for "after". */
  tasks: Task[];
  onSave: (patch: Partial<Task>) => Promise<void>;
  onDelete: () => Promise<void>;
  onSchedule: () => Promise<void>;
  /** Find time before it's due by moving less urgent blocks (shown as a proposal first). */
  onMakeRoom: () => Promise<void>;
  onClose: () => void;
}) {
  const { task } = props;
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const [estimateMin, setEstimate] = useState(task.estimateMin);
  const [priority, setPriority] = useState(task.priority);
  const [due, setDue] = useState(task.dueAt ? toLocalInput(task.dueAt) : '');
  const [projectId, setProjectId] = useState(task.projectId ?? '');
  const [checklist, setChecklist] = useState<ChecklistItem[]>(task.checklist);
  const [newStep, setNewStep] = useState('');
  const [waiting, setWaiting] = useState(task.status === 'waiting');
  const [waitingOn, setWaitingOn] = useState(task.waitingOn ?? '');
  const [followUp, setFollowUp] = useState(task.followUpAt ? toLocalInput(task.followUpAt) : '');
  const [recurrence, setRecurrence] = useState<Recurrence | null>(task.recurrence);
  const [pinned, setPinned] = useState(task.pinnedAt ? toLocalInput(task.pinnedAt) : '');
  const [afterTaskId, setAfter] = useState(task.afterTaskId ?? '');
  const [minChunk, setMinChunk] = useState(task.minChunkMin ?? 0);
  const [noSplit, setNoSplit] = useState(task.noSplit);
  const listInNotes = checklistFromNotes(notes, newId).items.length > 0;

  const save = () =>
    props.onSave({
      title,
      notes,
      estimateMin,
      priority,
      dueAt: due ? fromLocalInput(due) : null,
      projectId: projectId || null,
      checklist,
      waitingOn: waitingOn.trim() || null,
      followUpAt: waiting && followUp ? fromLocalInput(followUp) : waiting ? null : task.followUpAt,
      recurrence,
      pinnedAt: pinned ? fromLocalInput(pinned) : null,
      afterTaskId: afterTaskId || null,
      minChunkMin: minChunk >= 15 ? minChunk : null,
      noSplit,
      // Unticking "waiting" reopens the task; leave done tasks done.
      ...(waiting ? { status: 'waiting' as const } : task.status === 'waiting' ? { status: 'todo' as const } : {}),
    });
  const { busy, error, run, onSubmit } = useSubmit(save);

  const addStep = () => {
    const text = newStep.trim();
    if (!text) return;
    setChecklist([...checklist, { id: newId(), text, done: false }]);
    setNewStep('');
  };
  const listFromNotes = () => {
    const { items, rest } = checklistFromNotes(notes, newId);
    setChecklist([...checklist, ...items]);
    setNotes(rest);
  };
  const live = props.projects.filter((p) => !p.archived || p.id === task.projectId);

  return (
    <Modal title={task.status === 'waiting' ? 'Waiting on someone' : 'Task'} onClose={props.onClose}>
      <form onSubmit={onSubmit}>
        <label>
          Title
          <input value={title} onChange={(e) => setTitle(e.target.value)} required autoFocus />
        </label>
        <div className="row">
          <label>
            Project
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              <option value="">No project</option>
              {live.map((p) => (
                <option key={p.id} value={p.id}>
                  {projectLabel(p)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Priority
            <select value={priority} onChange={(e) => setPriority(Number(e.target.value))}>
              <option value={3}>High</option>
              <option value={2}>Normal</option>
              <option value={1}>Low</option>
            </select>
          </label>
        </div>
        <div className="row">
          <label>
            Time needed (minutes)
            <input type="number" min={5} max={1440} step={5} value={estimateMin} onChange={(e) => setEstimate(Number(e.target.value))} required />
          </label>
          <label>
            Due
            <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
          </label>
        </div>

        <fieldset className="checklist">
          <legend>Checklist {checklist.length > 0 && `(${checklist.filter((c) => c.done).length}/${checklist.length})`}</legend>
          <ul>
            {checklist.map((c, i) => (
              <li key={c.id}>
                <input
                  type="checkbox"
                  checked={c.done}
                  aria-label={`Done: ${c.text}`}
                  onChange={() => setChecklist(checklist.map((x) => (x.id === c.id ? { ...x, done: !x.done } : x)))}
                />
                <input
                  className="step-text"
                  value={c.text}
                  aria-label={`Step ${i + 1}`}
                  onChange={(e) => setChecklist(checklist.map((x) => (x.id === c.id ? { ...x, text: e.target.value } : x)))}
                />
                <button type="button" className="icon-btn" aria-label={`Remove ${c.text}`} onClick={() => setChecklist(checklist.filter((x) => x.id !== c.id))}>
                  ×
                </button>
              </li>
            ))}
          </ul>
          <div className="add-step">
            <input
              value={newStep}
              placeholder="Add a step"
              onChange={(e) => setNewStep(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addStep();
                }
              }}
            />
            <button type="button" className="btn" onClick={addStep} disabled={!newStep.trim()}>
              Add
            </button>
            {listInNotes && (
              <button type="button" className="btn" onClick={listFromNotes} title="Turn numbered or bulleted lines in the notes into steps">
                Make checklist from notes
              </button>
            )}
          </div>
        </fieldset>

        <fieldset className="schedule-fields">
          <legend>
            Scheduling
            {task.actualMin > 0 && <span className="hint"> · {task.actualMin} min spent so far</span>}
          </legend>
          <RepeatFields value={recurrence} onChange={setRecurrence} />
          <div className="row">
            <label title="Do it at exactly this time; Plan books it there and nowhere else">
              At exactly
              <input type="datetime-local" value={pinned} onChange={(e) => setPinned(e.target.value)} />
            </label>
            <label title="Not scheduled until this task is done or has its time booked">
              After
              <select value={afterTaskId} onChange={(e) => setAfter(e.target.value)}>
                <option value="">Any time</option>
                {props.tasks
                  .filter((t) => t.id !== task.id && t.status !== 'done')
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          <div className="row">
            <label title="Smallest block worth booking for it">
              Shortest block (minutes)
              <input type="number" min={0} max={480} step={15} value={minChunk || ''} placeholder="30" onChange={(e) => setMinChunk(Number(e.target.value))} />
            </label>
            <label className="inline">
              <input type="checkbox" checked={noSplit} onChange={(e) => setNoSplit(e.target.checked)} />
              In one sitting (never split)
            </label>
          </div>
        </fieldset>

        <fieldset className="waiting-fields">
          <label className="inline">
            <input type="checkbox" checked={waiting} onChange={(e) => setWaiting(e.target.checked)} disabled={task.status === 'done'} />
            Waiting on someone else (not scheduled until the follow-up)
          </label>
          {(waiting || waitingOn) && (
            <div className="row">
              <label>
                Who
                <input value={waitingOn} onChange={(e) => setWaitingOn(e.target.value)} placeholder="Name" required={waiting} />
              </label>
              {waiting && (
                <label>
                  Follow up
                  <input type="datetime-local" value={followUp} onChange={(e) => setFollowUp(e.target.value)} />
                </label>
              )}
            </div>
          )}
        </fieldset>

        <label>
          Notes
          <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </label>
        {task.labels.length > 0 && <p className="hint">Labels: {task.labels.map((l) => `+${l}`).join(' ')}</p>}
        {task.activity.length > 0 && (
          <section aria-label="Activity">
            <h3>Activity</h3>
            <ul className="activity">
              {task.activity.map((n) => (
                <li key={n.id}>
                  <small>
                    {fmtWhen(n.at)} · {n.author === 'user' ? 'You' : n.author === 'claude' ? 'Claude' : 'Planner'}
                  </small>
                  {n.text}
                </li>
              ))}
            </ul>
            {task.activityCount > task.activity.length && <p className="hint">{task.activityCount - task.activity.length} earlier, in the iPhone and Mac apps.</p>}
          </section>
        )}
        {task.source === 'gmail' && task.externalRef && (
          <div className="row-btns">
            {props.onOpenEmail && (
              <button type="button" className="btn" onClick={() => props.onOpenEmail!(task.externalRef!)}>
                Open email
              </button>
            )}
            <a className="btn" href={`https://mail.google.com/mail/#all/${task.externalRef}`} target="_blank" rel="noreferrer">
              Open in Gmail
            </a>
            {props.onKeepEmail && task.status !== 'done' && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                title="Nothing to do, but worth keeping: unstar it, file it under your keep label, and remove this task"
                onClick={() => run(() => props.onKeepEmail!(task.externalRef!))}
              >
                Keep email, no task
              </button>
            )}
          </div>
        )}
        {error && <p className="form-error">{error}</p>}
        <footer>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={() => run(props.onDelete)}>
            Delete task
          </button>
          {task.status !== 'done' && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              title={task.status === 'someday' ? 'Put it back on the open list' : 'Keep it, but off the list and the calendar'}
              onClick={() => run(() => props.onSave({ status: task.status === 'someday' ? 'todo' : 'someday' }))}
            >
              {task.status === 'someday' ? 'Bring back' : 'Someday'}
            </button>
          )}
          <span className="spacer" />
          {task.status === 'todo' && !waiting && due && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              title="Move less urgent blocks out of the way so this gets done before it's due"
              onClick={() => run(async () => { await save(); await props.onMakeRoom(); })}
            >
              Make room
            </button>
          )}
          {task.status === 'todo' && !waiting && (
            <button type="button" className="btn" disabled={busy} onClick={() => run(async () => { await save(); await props.onSchedule(); })}>
              Save and find a time
            </button>
          )}
          <button className="btn btn-primary" disabled={busy}>
            Save task
          </button>
        </footer>
      </form>
    </Modal>
  );
}

// ---- event

export type EventDraft = {
  id?: string;
  title: string;
  startAt: string;
  endAt: string;
  notes: string;
  taskId: string | null;
  taskIds?: string[];
  outcome?: CalEvent['outcome'];
  source: CalEvent['source'];
  allDay: boolean;
  ignored?: boolean;
  free?: boolean;
  calendarFree?: boolean;
  externalId?: string | null;
};

export function EventDialog(props: {
  event: EventDraft;
  onSave: (patch: { title: string; startAt: string; endAt: string; notes: string }) => Promise<void>;
  /** For a repeating event from the device's calendars, 'future' also deletes the rest of the series. */
  onDelete: (span?: 'this' | 'future') => Promise<void>;
  /** How a task block went: done (finish its tasks), missed (find new time), or clear the mark. */
  onMark: (outcome: 'done' | 'missed' | 'clear') => Promise<void>;
  /** Leave a calendar event (or its series) out of planning, or bring it back. */
  onIgnore: (scope: 'event' | 'series', ignore: boolean) => Promise<void>;
  /** Show it as free (still on the calendar, other work can go over it), or as busy again. */
  onFree: (scope: 'event' | 'series', free: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const { event } = props;
  const isNew = !event.id;
  const fromDevice = event.source === 'device';
  const repeats = fromDevice && !!event.externalId && occurrenceStart(event.externalId) !== null;
  const [title, setTitle] = useState(event.title);
  const [start, setStart] = useState(toLocalInput(event.startAt));
  const [end, setEnd] = useState(toLocalInput(event.endAt));
  const [notes, setNotes] = useState(event.notes);
  const { busy, error, run, onSubmit } = useSubmit(() =>
    props.onSave({ title, startAt: fromLocalInput(start), endAt: fromLocalInput(end), notes }),
  );

  // Moving the start keeps the length, the way every calendar does.
  const changeStart = (v: string) => {
    if (v && start && end) {
      const len = Date.parse(fromLocalInput(end)) - Date.parse(fromLocalInput(start));
      setEnd(toLocalInput(new Date(Date.parse(fromLocalInput(v)) + len)));
    }
    setStart(v);
  };

  return (
    <Modal title={isNew ? 'New event' : event.taskId ? 'Time block' : 'Event'} onClose={props.onClose}>
      <form onSubmit={onSubmit}>
        {event.taskId && <p className="hint">Time reserved for a task. Moving or removing it leaves the task itself alone.</p>}
        {event.source === 'google' && <p className="hint">From Google Calendar. Changes you save here are written back to it.</p>}
        {fromDevice && (
          <p className="hint">
            From your Apple Calendar. {event.allDay ? 'Move all-day events there; you can delete it here.' : 'You can move or delete it here; change anything else there.'} Changes
            are made in your calendar the next time your Mac syncs.
          </p>
        )}
        <label>
          Title
          <input value={title} onChange={(e) => setTitle(e.target.value)} required autoFocus={isNew} disabled={!!event.taskId || fromDevice} />
        </label>
        {event.allDay ? (
          <p className="hint">All-day event on {fmtWhen(event.startAt, false)}.</p>
        ) : (
          <div className="row">
            <label>
              Starts
              <input type="datetime-local" value={start} onChange={(e) => changeStart(e.target.value)} required />
            </label>
            <label>
              Ends
              <input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} required />
            </label>
          </div>
        )}
        <label>
          Notes
          <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} disabled={fromDevice} />
        </label>
        {!isNew && !event.taskId && !event.taskIds?.length && !event.allDay && !event.ignored && (
          <>
            {event.calendarFree ? (
              <p className="hint">Shown as free in your calendar, so tasks can be planned over it.</p>
            ) : event.free ? (
              <>
                <p className="hint">Shown as free: tasks can be planned over it.</p>
                <div className="row-btns">
                  <button type="button" className="btn" disabled={busy} onClick={() => run(() => props.onFree('event', false))}>
                    Show as busy
                  </button>
                  <button type="button" className="btn" disabled={busy} title="Every event in this repeating series" onClick={() => run(() => props.onFree('series', false))}>
                    Show the series as busy
                  </button>
                </div>
              </>
            ) : (
              <div className="row-btns">
                <button type="button" className="btn" disabled={busy} title="Keep it on the calendar, but let tasks be planned over it" onClick={() => run(() => props.onFree('event', true))}>
                  Show as free
                </button>
                <button type="button" className="btn" disabled={busy} title="Every event in this repeating series" onClick={() => run(() => props.onFree('series', true))}>
                  Show the series as free
                </button>
              </div>
            )}
          </>
        )}
        {!isNew && !event.taskId && !event.taskIds?.length && (
          <div className="row-btns">
            {event.ignored ? (
              <button type="button" className="btn" disabled={busy} onClick={() => run(() => props.onIgnore('event', false))}>
                Count it when planning again
              </button>
            ) : (
              <>
                <button type="button" className="btn" disabled={busy} title="Plan tasks as if this event weren't there" onClick={() => run(() => props.onIgnore('event', true))}>
                  Ignore when planning
                </button>
                <button type="button" className="btn" disabled={busy} title="Every event in this repeating series" onClick={() => run(() => props.onIgnore('series', true))}>
                  Ignore the whole series
                </button>
              </>
            )}
          </div>
        )}
        {error && <p className="form-error">{error}</p>}
        <footer>
          {!isNew && (
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => run(() => props.onDelete('this'))}>
              {event.taskId ? 'Remove block' : repeats ? 'Delete this event' : 'Delete event'}
            </button>
          )}
          {!isNew && repeats && (
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              title="This occurrence and every later one in the series"
              onClick={() => confirm(`Delete "${event.title}" and every later event in the series?`) && run(() => props.onDelete('future'))}
            >
              Delete all future events
            </button>
          )}
          <span className="spacer" />
          {!isNew && event.source === 'local' && (event.taskId || event.taskIds?.length) ? (
            event.outcome ? (
              <button type="button" className="btn" disabled={busy} onClick={() => run(() => props.onMark('clear'))}>
                Undo {event.outcome === 'done' ? 'done' : 'missed'}
              </button>
            ) : (
              <>
                <button type="button" className="btn" disabled={busy} onClick={() => run(() => props.onMark('missed'))}>
                  Missed
                </button>
                <button type="button" className="btn" disabled={busy} onClick={() => run(() => props.onMark('done'))}>
                  {event.taskIds?.length ? 'Mark tasks done' : 'Mark task done'}
                </button>
              </>
            )
          ) : null}
          {!(fromDevice && event.allDay) && (
            <button className="btn btn-primary" disabled={busy}>
              {isNew ? 'Add event' : 'Save changes'}
            </button>
          )}
        </footer>
      </form>
    </Modal>
  );
}

// ---- projects

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

type ProjectDraft = Omit<Project, 'id' | 'sortOrder' | 'archived' | 'journal' | 'version'> & { id?: string; archived: boolean };
const blankProject = (): ProjectDraft => ({ name: '', tag: '', color: 'teal', emoji: '', archived: false, windows: [], windowStrict: false, hostMatch: null, links: [], brief: '' });

export function ProjectsDialog(props: {
  projects: Project[];
  onSave: (draft: ProjectDraft) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  const [editing, setEditing] = useState<ProjectDraft | null>(null);
  // The dialog stays open between saves, so busy has to clear on success too.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const visible = props.projects.filter((p) => !p.archived);
  const archived = props.projects.filter((p) => p.archived);

  if (editing) {
    return (
      <ProjectForm
        draft={editing}
        busy={busy}
        error={error}
        onCancel={() => setEditing(null)}
        onSave={(d) => run(async () => {
          await props.onSave(d);
          setEditing(null);
        })}
        onRemove={editing.id ? () => run(async () => {
          await props.onRemove(editing.id!);
          setEditing(null);
        }) : undefined}
        onClose={props.onClose}
      />
    );
  }

  return (
    <Modal title="Projects" onClose={props.onClose}>
      <p className="hint">Type #tag in the capture bar to file a task under a project. Projects can have their own hours for scheduling.</p>
      <ul className="proj-list">
        {visible.map((p) => (
          <li key={p.id} style={projectStyle(p)}>
            <i className="dot" aria-hidden="true" />
            <span className="proj-name">{projectLabel(p)}</span>
            <code>#{p.tag}</code>
            <span className="hint">{p.windows.length || p.hostMatch ? 'Own hours' : 'Working hours'}</span>
            <button className="btn" onClick={() => setEditing({ ...p })}>
              Edit
            </button>
          </li>
        ))}
      </ul>
      {archived.length > 0 && (
        <details>
          <summary>Archived ({archived.length})</summary>
          <ul className="proj-list">
            {archived.map((p) => (
              <li key={p.id} style={projectStyle(p)}>
                <i className="dot" aria-hidden="true" />
                <span className="proj-name">{projectLabel(p)}</span>
                <button className="btn" onClick={() => run(() => props.onSave({ ...p, archived: false }))}>
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
      {error && <p className="form-error">{error}</p>}
      <footer>
        <span className="spacer" />
        <button className="btn btn-primary" onClick={() => setEditing(blankProject())}>
          New project
        </button>
      </footer>
    </Modal>
  );
}

function ProjectForm(props: {
  draft: ProjectDraft;
  busy: boolean;
  error: string;
  onSave: (d: ProjectDraft) => void;
  onRemove?: () => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  const [d, setD] = useState(props.draft);
  const setWindow = (i: number, w: TimeWindow) => setD({ ...d, windows: d.windows.map((x, j) => (j === i ? w : x)) });
  return (
    <Modal title={d.id ? `Edit ${d.name}` : 'New project'} onClose={props.onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          props.onSave(d);
        }}
      >
        <div className="row">
          <label>
            Name
            <input value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} required autoFocus />
          </label>
          <label>
            Tag (for #capture)
            <input value={d.tag} onChange={(e) => setD({ ...d, tag: e.target.value })} placeholder="from the name" />
          </label>
        </div>
        <div className="row">
          <label>
            Emoji
            <input value={d.emoji} onChange={(e) => setD({ ...d, emoji: e.target.value })} maxLength={8} />
          </label>
          <fieldset className="colors">
            <legend>Colour</legend>
            {PROJECT_COLORS.map((c) => (
              <label key={c} className={`swatch${d.color === c ? ' is-on' : ''}`} style={{ ['--proj' as string]: `var(--p-${c})` }} title={c}>
                <input type="radio" name="color" value={c} checked={d.color === c} onChange={() => setD({ ...d, color: c as ProjectColor })} />
              </label>
            ))}
          </fieldset>
        </div>

        <label>
          Brief
          <textarea
            rows={4}
            value={d.brief}
            onChange={(e) => setD({ ...d, brief: e.target.value })}
            placeholder="What this project is for, how you'll know it's working, standing rules"
          />
        </label>

        <h3>When to schedule it</h3>
        <p className="hint">Leave empty to use your working hours.</p>
        {d.windows.map((w, i) => (
          <div key={i} className="window-row">
            <fieldset className="days">
              {WEEKDAYS.map((name, di) => (
                <label key={name} className="day-toggle">
                  <input
                    type="checkbox"
                    checked={w.days.includes(di + 1)}
                    onChange={() =>
                      setWindow(i, { ...w, days: w.days.includes(di + 1) ? w.days.filter((x) => x !== di + 1) : [...w.days, di + 1].sort() })
                    }
                  />
                  <span>{name}</span>
                </label>
              ))}
            </fieldset>
            <input type="time" value={w.start} onChange={(e) => setWindow(i, { ...w, start: e.target.value })} aria-label="From" required />
            <input type="time" value={w.end} onChange={(e) => setWindow(i, { ...w, end: e.target.value })} aria-label="Until" required />
            <button type="button" className="icon-btn" aria-label="Remove these hours" onClick={() => setD({ ...d, windows: d.windows.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button type="button" className="btn" onClick={() => setD({ ...d, windows: [...d.windows, { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' }] })}>
          Add hours
        </button>
        <label>
          Also use calendar events whose title contains
          <input value={d.hostMatch ?? ''} onChange={(e) => setD({ ...d, hostMatch: e.target.value || null })} placeholder="e.g. Career block" />
        </label>
        <label className="inline">
          <input type="checkbox" checked={d.windowStrict} onChange={(e) => setD({ ...d, windowStrict: e.target.checked })} />
          Only these hours (don't fall back to working hours when they're full)
        </label>

        {props.error && <p className="form-error">{props.error}</p>}
        <footer>
          {props.onRemove && (
            <button type="button" className="btn btn-danger" disabled={props.busy} onClick={props.onRemove} title="Archives it if it has tasks">
              Remove
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="btn" onClick={props.onCancel}>
            Back
          </button>
          <button className="btn btn-primary" disabled={props.busy}>
            Save project
          </button>
        </footer>
      </form>
    </Modal>
  );
}

// ---- settings

type Range = TimeWindow & { mode?: 'deep' | 'quick' };

/** Rows of days + from/until, for per-day working hours and for breaks. */
function RangeRows({ label, rows, onChange, modes }: { label: string; rows: Range[]; onChange: (rows: Range[]) => void; modes?: boolean }) {
  const set = (i: number, patch: Partial<Range>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="ranges">
      {rows.map((r, i) => (
        <div key={i} className="range-row">
          <div className="weekdays" role="group" aria-label={`${label} ${i + 1}: days`}>
            {WEEKDAYS.map((d, k) => (
              <label key={d} className="inline">
                <input
                  type="checkbox"
                  checked={r.days.includes(k + 1)}
                  onChange={() => set(i, { days: r.days.includes(k + 1) ? r.days.filter((x) => x !== k + 1) : [...r.days, k + 1].sort() })}
                />
                {d}
              </label>
            ))}
          </div>
          <input type="time" aria-label="From" value={r.start} onChange={(e) => set(i, { start: e.target.value })} required />
          <input type="time" aria-label="Until" value={r.end} onChange={(e) => set(i, { end: e.target.value })} required />
          {modes && (
            <select aria-label="Kind of work" value={r.mode ?? ''} onChange={(e) => set(i, { mode: (e.target.value || undefined) as Range['mode'] })}>
              <option value="">Any work</option>
              <option value="deep">Long tasks</option>
              <option value="quick">Short tasks</option>
            </select>
          )}
          <button type="button" className="icon-btn" aria-label={`Remove ${label.toLowerCase()} ${i + 1}`} onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
      <button type="button" className="btn" onClick={() => onChange([...rows, { days: [1, 2, 3, 4, 5], start: '12:00', end: '13:00' }])}>
        Add {label.toLowerCase()}
      </button>
    </div>
  );
}

const words = (list: string[]) => list.join(', ');
const unwords = (text: string) => text.split(',').map((w) => w.trim()).filter(Boolean);

interface AccessToken { id: string; name: string; kind: 'device' | 'mcp'; scope: 'full' | 'read'; createdAt: string; lastUsedAt: string | null; oauthClient: string | null }
interface AccessSession { id: string; createdAt: string; lastSeenAt: string; userAgent: string; ip: string; current: boolean }

/** The `planner://connect` link for a new app token, as a QR code to scan with the iPhone camera and a link to click on the Mac. */
export function connectLink(server: string, token: string): string {
  return `planner://connect?${new URLSearchParams({ server, token }).toString()}`;
}

function ConnectCode({ token }: { token: string }) {
  const link = connectLink(window.location.origin, token);
  const [qr, setQr] = useState<string | null>(null);
  useEffect(() => {
    QRCode.toDataURL(link, { margin: 1, width: 220, errorCorrectionLevel: 'M' })
      .then(setQr)
      .catch(() => setQr(null));
  }, [link]);
  return (
    <div className="connect-code">
      {qr && <img src={qr} width={180} height={180} alt="QR code that connects the Planner app to this server" />}
      <div>
        <p>
          <b>Connect in one step.</b> Scan this with the iPhone camera, or on the Mac click <a href={link}>Open in Planner</a>. The app asks before it saves the token.
        </p>
        <p className="hint">The code holds the token, so don't share a screenshot of it.</p>
      </div>
    </div>
  );
}

/** Who can get in: browser sessions, device tokens, agent tokens and connected connectors, each revocable. */
function AccessSection() {
  const [data, setData] = useState<{ sessions: AccessSession[]; tokens: AccessToken[] } | null>(null);
  const [made, setMade] = useState<{ name: string; token: string; device: boolean } | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'device' | 'mcp-full' | 'mcp-read'>('device');
  const [err, setErr] = useState<string | null>(null);
  const load = () => api('GET', '/access').then(setData).catch((e) => setErr(e.message));
  useEffect(() => {
    void load();
  }, []);
  const create = async () => {
    try {
      const res = await api('POST', '/access/tokens', {
        name: name.trim(),
        kind: kind === 'device' ? 'device' : 'mcp',
        scope: kind === 'mcp-read' ? 'read' : 'full',
      });
      setMade({ name: name.trim(), token: res.token, device: kind === 'device' });
      setName('');
      void load();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const revoke = async (path: string) => {
    await api('DELETE', path).catch((e) => setErr(e.message));
    void load();
  };
  const browser = (ua: string) => (/iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : 'Browser');
  if (!data) return <p className="hint">{err ?? 'Loading…'}</p>;
  return (
    <div className="access">
      <h4>Signed-in browsers</h4>
      <ul className="access-list">
        {data.sessions.map((s) => (
          <li key={s.id}>
            <span>
              {browser(s.userAgent)} {s.current && <b>(this one)</b>}
              <small> · last used {fmtWhen(s.lastSeenAt)}</small>
            </span>
            {!s.current && (
              <button type="button" className="btn" onClick={() => revoke(`/access/sessions/${s.id}`)}>
                Sign out
              </button>
            )}
          </li>
        ))}
      </ul>
      <h4>Devices, agents and connectors</h4>
      <ul className="access-list">
        {data.tokens.length === 0 && <li className="hint">None yet. The apps can also use the server's DEVICE_TOKEN, and agents its MCP_TOKEN.</li>}
        {data.tokens.map((t) => (
          <li key={t.id}>
            <span>
              {t.name} <small>· {t.kind === 'device' ? 'app' : t.oauthClient ? 'connector' : 'agent'}{t.scope === 'read' ? ', read only' : ''} · {t.lastUsedAt ? `last used ${fmtWhen(t.lastUsedAt)}` : 'not used yet'}</small>
            </span>
            <button type="button" className="btn btn-danger" onClick={() => revoke(`/access/tokens/${t.id}`)}>
              {t.oauthClient ? 'Disconnect' : 'Revoke'}
            </button>
          </li>
        ))}
      </ul>
      {made && (
        <div className="notice" role="status">
          <span>
            Token for {made.name}, shown once: <code>{made.token}</code>
          </span>
          <button type="button" className="btn" onClick={() => navigator.clipboard.writeText(made.token)}>
            Copy
          </button>
        </div>
      )}
      {made?.device && <ConnectCode token={made.token} />}
      <div className="row">
        <label>
          New token for
          <input value={name} placeholder="Connor's iPhone" onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Kind
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            <option value="device">iPhone or Mac app</option>
            <option value="mcp-full">Agent (read and change)</option>
            <option value="mcp-read">Agent (read only)</option>
          </select>
        </label>
      </div>
      <button type="button" className="btn" disabled={!name.trim()} onClick={create}>
        Create token
      </button>
      {err && <p className="form-error">{err}</p>}
    </div>
  );
}

export function SettingsDialog(props: {
  settings: Settings;
  google: GoogleStatus;
  gmail: GmailStatus;
  canSignOut: boolean;
  /** The public /mcp address (MCP_PUBLIC_URL), when the server knows it. */
  mcpUrl: string | null;
  onSave: (patch: Partial<Settings>) => Promise<void>;
  onSync: () => Promise<void>;
  onDisconnect: () => Promise<void>;
  onCheckReplies: () => Promise<void>;
  onDisconnectGmail: () => Promise<void>;
  onSignOut: () => void;
  onClose: () => void;
}) {
  const { google, gmail } = props;
  const [s, setS] = useState(props.settings);
  const [copied, setCopied] = useState(false);
  const { busy, error, run, onSubmit } = useSubmit(() => props.onSave({ ...s, timezoneConfirmed: true }));
  const zones: string[] = (Intl as any).supportedValuesOf?.('timeZone') ?? [];
  const mcpUrl = props.mcpUrl ?? `${location.origin}/mcp`;
  const toggleDay = (d: number) =>
    setS({ ...s, workDays: s.workDays.includes(d) ? s.workDays.filter((x) => x !== d) : [...s.workDays, d].sort() });

  return (
    <Modal title="Settings" onClose={props.onClose}>
      <form onSubmit={onSubmit}>
        <h3>Working hours</h3>
        <p className="hint">Planner only proposes task blocks inside these hours.</p>
        <label className="inline">
          <input
            type="checkbox"
            checked={s.workHours.length > 0}
            onChange={(e) =>
              setS({ ...s, workHours: e.target.checked ? [{ days: s.workDays, start: s.workStart, end: s.workEnd }] : [] })
            }
          />
          Different hours on different days
        </label>
        {s.workHours.length > 0 ? (
          <RangeRows label="Hours" rows={s.workHours} modes onChange={(workHours) => setS({ ...s, workHours })} />
        ) : (
        <>
        <div className="row">
          <label>
            From
            <input type="time" value={s.workStart} onChange={(e) => setS({ ...s, workStart: e.target.value })} required />
          </label>
          <label>
            Until
            <input type="time" value={s.workEnd} onChange={(e) => setS({ ...s, workEnd: e.target.value })} required />
          </label>
        </div>
        <fieldset className="days">
          <legend>Working days</legend>
          {WEEKDAYS.map((name, i) => (
            <label key={name} className="day-toggle">
              <input type="checkbox" checked={s.workDays.includes(i + 1)} onChange={() => toggleDay(i + 1)} />
              <span>{name}</span>
            </label>
          ))}
        </fieldset>
        </>
        )}
        <h4>Breaks</h4>
        <p className="hint">Kept free inside working hours, like lunch.</p>
        <RangeRows label="Break" rows={s.breaks} onChange={(breaks) => setS({ ...s, breaks })} />
        <div className="row">
          <label>
            Most task time in a day (hours; 0 = no limit)
            <input type="number" min={0} max={24} step={0.5} value={s.dailyCapMin / 60} onChange={(e) => setS({ ...s, dailyCapMin: Math.round(Number(e.target.value) * 60) })} />
          </label>
        </div>
        <div className="row">
          <label title="Events with these words in the title always block time, even all-day ones (a shift)">
            Always busy (words in the title, comma separated)
            <input value={words(s.busyMatch)} placeholder="shift, travel" onChange={(e) => setS({ ...s, busyMatch: unwords(e.target.value) })} />
          </label>
          <label title="Events with these words in the title are ignored when planning">
            Ignore when planning
            <input value={words(s.ignoreMatch)} placeholder="reminder, tentative" onChange={(e) => setS({ ...s, ignoreMatch: unwords(e.target.value) })} />
          </label>
        </div>
        <div className="row">
          <label>
            Longest single block (minutes)
            <input type="number" min={30} max={480} step={15} value={s.maxBlockMin} onChange={(e) => setS({ ...s, maxBlockMin: Number(e.target.value) })} />
          </label>
          <label>
            Plan this many days ahead
            <input type="number" min={1} max={60} value={s.horizonDays} onChange={(e) => setS({ ...s, horizonDays: Number(e.target.value) })} />
          </label>
        </div>
        <div className="row">
          <label>
            Buffer around long events (minutes)
            <input type="number" min={0} max={120} step={5} value={s.bufferMin} onChange={(e) => setS({ ...s, bufferMin: Number(e.target.value) })} />
          </label>
          <label>
            …for events at least (minutes)
            <input type="number" min={15} max={1440} step={15} value={s.bufferMinEventMin} onChange={(e) => setS({ ...s, bufferMinEventMin: Number(e.target.value) })} />
          </label>
        </div>
        <label>
          Rebook blocks nobody marks, after (hours; 0 = never)
          <input type="number" min={0} max={72} value={s.rebookAfterHours} onChange={(e) => setS({ ...s, rebookAfterHours: Number(e.target.value) })} />
        </label>
        <label>
          Timezone
          <input list="zones" value={s.timezone} onChange={(e) => setS({ ...s, timezone: e.target.value })} required />
          <datalist id="zones">
            {zones.map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
        </label>

        <h3>Google Calendar</h3>
        {!google.configured ? (
          <p className="hint">Not set up on this server yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (the README walks through it), then restart.</p>
        ) : google.connected ? (
          <>
            <p className="hint">
              Connected to your primary calendar.{' '}
              {google.lastSyncAt ? `Last synced ${fmtWhen(google.lastSyncAt)}.` : 'Not synced yet.'}
            </p>
            <div className="row-btns">
              <button type="button" className="btn" disabled={busy} onClick={() => run(props.onSync)}>
                Sync now
              </button>
              <button type="button" className="btn btn-danger" disabled={busy} onClick={() => run(props.onDisconnect)}>
                Disconnect
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="hint">Connect to see your real meetings here and have task blocks appear on your Google Calendar.</p>
            <a className="btn" href="/api/google/connect">
              Connect Google Calendar
            </a>
          </>
        )}
        {google.error && <p className="form-error">{google.error}</p>}

        <h3>Gmail</h3>
        {!gmail.configured ? (
          <p className="hint">Uses the same Google setup as Google Calendar (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET).</p>
        ) : gmail.connected ? (
          <>
            <p className="hint">
              Your inbox is in the Inbox section, and Planner watches for replies from people you're waiting on.{' '}
              {gmail.lastCheckAt ? `Last checked ${fmtWhen(gmail.lastCheckAt)}.` : 'Not checked yet.'}
            </p>
            <fieldset className="capture-fields">
              <legend>Turn email into tasks on its own</legend>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={s.gmailCapture.starred}
                  onChange={(e) => setS({ ...s, gmailCapture: { ...s.gmailCapture, starred: e.target.checked } })}
                />
                Starred emails
              </label>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={s.gmailCapture.label}
                  onChange={(e) => setS({ ...s, gmailCapture: { ...s.gmailCapture, label: e.target.checked } })}
                />
                Emails with the label
                <input className="label-name" value={s.gmailLabel} aria-label="Gmail label" onChange={(e) => setS({ ...s, gmailLabel: e.target.value })} />
              </label>
              <label>
                When a task from an email is done or dropped, file the email under
                <input className="label-name" value={s.gmailKeepLabel} placeholder="(don't)" aria-label="Keep label" onChange={(e) => setS({ ...s, gmailKeepLabel: e.target.value })} />
              </label>
              <p className="hint">
                Checked every two minutes. Emails already starred came in as tasks in the “Starred email” project, which isn't put
                on the calendar until each is triaged. The email stays in your inbox; finishing or dropping its task takes the star
                off and files it under that label.
              </p>
            </fieldset>
            <div className="row-btns">
              <button type="button" className="btn" disabled={busy} onClick={() => run(props.onCheckReplies)}>
                Check now
              </button>
              <button type="button" className="btn btn-danger" disabled={busy} onClick={() => run(props.onDisconnectGmail)}>
                Disconnect
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="hint">
              See your inbox here, turn emails into tasks (or star them in Gmail), reply, and have follow-ups marked “replied”
              when the person writes back. Separate from Google Calendar, so it doesn't change where your calendar comes from.
            </p>
            <a className="btn" href="/api/gmail/connect">
              Connect Gmail
            </a>
          </>
        )}
        {gmail.error && <p className="form-error">{gmail.error}</p>}

        <h3>Agents</h3>
        <p className="hint">
          Add this address as a connector in Claude (Settings › Connectors): it signs in here with your Planner password, and you
          choose full or read-only access. Other MCP clients can send an agent token (below) as a bearer token.
        </p>
        <div className="copy-row">
          <code>{mcpUrl}</code>
          <button
            type="button"
            className="btn"
            onClick={() => navigator.clipboard.writeText(mcpUrl).then(() => setCopied(true))}
          >
            {copied ? 'Copied' : 'Copy address'}
          </button>
        </div>

        <h3>Access</h3>
        <AccessSection />

        <h3>Your data</h3>
        <p className="hint">
          Download everything (tasks, events, projects and settings) as one JSON file. Google and Gmail sign-ins are not
          included. The server also keeps a copy of its database every night.
        </p>
        <a className="btn" href="/api/export" download>
          Export data
        </a>

        {error && <p className="form-error">{error}</p>}
        <footer>
          {props.canSignOut && (
            <button type="button" className="btn" onClick={props.onSignOut}>
              Sign out
            </button>
          )}
          <span className="spacer" />
          <button className="btn btn-primary" disabled={busy}>
            Save settings
          </button>
        </footer>
      </form>
    </Modal>
  );
}
