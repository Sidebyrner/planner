import type { AppState, CalEvent, Task } from '../shared/types';
import { ProjectChip } from './Tasks';
import type { ProjectMap } from './projects';
import { fmtDuration, fmtTime, fmtWhen, sameDay } from './util';

interface Props {
  state: AppState;
  projects: ProjectMap;
  onMark: (block: CalEvent, outcome: 'done' | 'missed', finish: boolean) => void;
  onExtend: (block: CalEvent) => void;
  onToggleTask: (t: Task) => void;
  onOpenTask: (t: Task) => void;
  onOpenEvent: (e: CalEvent) => void;
  onPlanToday: () => void;
}

const isBlock = (e: CalEvent) => !!e.taskId || e.taskIds.length > 0;
const tasksIn = (e: CalEvent, tasks: Task[]) => tasks.filter((t) => t.id === e.taskId || e.taskIds.includes(t.id));

/** The day at a glance: what's on now, blocks to check off, what's due, who to chase. */
export function Today({ state, projects, ...on }: Props) {
  const now = Date.now();
  const today = new Date();
  const timed = state.events.filter((e) => !e.allDay).sort((a, b) => a.startAt.localeCompare(b.startAt));
  const current = timed.filter((e) => Date.parse(e.startAt) <= now && Date.parse(e.endAt) > now).at(-1);
  const next = timed.find((e) => Date.parse(e.startAt) > now);
  const later = timed.filter((e) => Date.parse(e.startAt) > now && sameDay(new Date(e.startAt), today) && e !== next);
  const review = state.events
    .filter((e) => isBlock(e) && e.source === 'local' && !e.outcome && Date.parse(e.endAt) <= now && Date.parse(e.endAt) > now - 2 * 86400_000)
    .filter((e) => tasksIn(e, state.tasks).some((t) => t.status === 'todo'))
    .sort((a, b) => a.startAt.localeCompare(b.startAt));
  const endOfToday = new Date(today);
  endOfToday.setHours(23, 59, 59, 999);
  const open = state.tasks.filter((t) => t.status === 'todo' && !(t.showFrom && Date.parse(t.showFrom) > now));
  const due = open.filter((t) => t.dueAt && Date.parse(t.dueAt) <= endOfToday.getTime() && !t.waitingOn);
  const chase = state.tasks.filter((t) => t.waitingOn && t.status === 'todo');
  const hour = today.getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  const blockCard = (e: CalEvent, label: string) => {
    const tasks = tasksIn(e, state.tasks);
    const step = tasks.flatMap((t) => t.checklist.filter((c) => !c.done).map((c) => c.text))[0];
    const local = isBlock(e) && e.source === 'local';
    return (
      <div className="now-card">
        <span className="eyebrow">{label}</span>
        <button className="link-title" onClick={() => on.onOpenEvent(e)}>
          {e.title}
        </button>
        <span className="hint">
          {Date.parse(e.startAt) <= now ? `until ${fmtTime(e.endAt)}` : `${fmtWhen(e.startAt)} to ${fmtTime(e.endAt)}`}
          {e.projectId && <> · <ProjectChip project={projects.get(e.projectId)} /></>}
        </span>
        {step && <p className="next-step">Next step: {step}</p>}
        {local && !e.outcome && (
          <div className="row-btns">
            <button className="btn btn-primary" onClick={() => on.onMark(e, 'done', true)}>
              Done
            </button>
            {label === 'Now' && (
              <button className="btn" onClick={() => on.onExtend(e)}>
                +15 min
              </button>
            )}
            <button className="btn" onClick={() => on.onMark(e, 'missed', false)}>
              Skip
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="today" aria-label="Today">
      <header>
        <p className="hint">{today.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</p>
        <h2>{greeting}</h2>
        <p className="hint">
          {due.length ? `${due.length} due today` : 'Nothing due today'}
          {chase.length ? ` · ${chase.length} to chase` : ''}
        </p>
      </header>

      {current && blockCard(current, 'Now')}
      {next && blockCard(next, current ? 'Next' : 'Next up')}
      {!current && !next && <p className="empty">Nothing else on the calendar today.</p>}

      {review.length > 0 && (
        <div className="card">
          <h3>Did these happen?</h3>
          <ul className="review">
            {review.map((e) => (
              <li key={e.id}>
                <span>
                  {e.title}
                  <small> · {fmtWhen(e.startAt)}</small>
                </span>
                <button className="btn" onClick={() => on.onMark(e, 'missed', false)}>
                  Missed
                </button>
                <button className="btn btn-primary" onClick={() => on.onMark(e, 'done', false)}>
                  Done
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="card">
        <h3>Due today</h3>
        {due.length === 0 ? (
          <p className="hint">Nothing due today.</p>
        ) : (
          <ul className="task-list">
            {due.map((t) => (
              <li key={t.id}>
                <input type="checkbox" aria-label={`Done: ${t.title}`} onChange={() => on.onToggleTask(t)} />
                <button className="link-title" onClick={() => on.onOpenTask(t)}>
                  {t.title}
                </button>
                <small>{fmtDuration(t.estimateMin)}</small>
              </li>
            ))}
          </ul>
        )}
        <button className="btn" onClick={on.onPlanToday}>
          Plan the rest of today
        </button>
      </div>

      {chase.length > 0 && (
        <div className="card">
          <h3>Follow up</h3>
          <ul className="task-list">
            {chase.map((t) => (
              <li key={t.id}>
                <button className="link-title" onClick={() => on.onOpenTask(t)}>
                  {t.waitingOn}: {t.title}
                </button>
                {t.repliedAt && <small className="good">replied</small>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {later.length > 0 && (
        <div className="card">
          <h3>Later today</h3>
          <ul className="task-list">
            {later.map((e) => (
              <li key={e.id}>
                <small>{fmtTime(e.startAt)}</small>
                <button className="link-title" onClick={() => on.onOpenEvent(e)}>
                  {e.title}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
