import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { workRanges, type CalEvent, type ProposedBlock, type Settings } from '../shared/types';
import { projectStyle, type ProjectMap } from './projects';
import { addDays, atTime, browserZone, currentZone, dayOfMonth, fmtHour, fmtTime, fmtWeekday, isoWeekday, sameDay } from './util';

const HOUR_H = 52;
const SNAP = 15;

/** What is being dragged. Kept here because drop targets cannot read drag data until the drop. */
export const drag: { current: null | { kind: 'task'; id: string; minutes: number } | { kind: 'event'; id: string; minutes: number; grabMin: number } } = {
  current: null,
};

interface Placed {
  key: string;
  top: number;
  height: number;
  col: number;
  cols: number;
  startsAt: Date;
  endsAt: Date;
  event?: CalEvent;
  proposal?: ProposedBlock;
}

/** Lay out one day's blocks side by side where they overlap. */
function place(day: Date, dayEnd: Date, events: CalEvent[], proposals: ProposedBlock[]): Placed[] {
  const d0 = day.getTime();
  const d1 = dayEnd.getTime();
  const items: Placed[] = [];
  const add = (startAt: string, endAt: string, rest: Partial<Placed> & { key: string }) => {
    const s = Math.max(Date.parse(startAt), d0);
    const e = Math.min(Date.parse(endAt), d1);
    if (e <= s) return;
    items.push({
      top: ((s - d0) / 3600_000) * HOUR_H,
      height: Math.max(((e - s) / 3600_000) * HOUR_H, 18),
      col: 0,
      cols: 1,
      startsAt: new Date(startAt),
      endsAt: new Date(endAt),
      ...rest,
    });
  };
  for (const e of events) if (!e.allDay) add(e.startAt, e.endAt, { key: e.id, event: e });
  for (const p of proposals) add(p.startAt, p.endAt, { key: `p-${p.taskId}-${p.startAt}`, proposal: p });
  items.sort((a, b) => a.top - b.top || b.height - a.height);

  let cluster: Placed[] = [];
  let clusterEnd = -1;
  const flush = () => {
    const cols = Math.max(...cluster.map((c) => c.col)) + 1;
    for (const c of cluster) c.cols = cols;
    cluster = [];
  };
  for (const it of items) {
    if (cluster.length && it.top >= clusterEnd) flush();
    const taken = new Set(cluster.filter((c) => c.top + c.height > it.top).map((c) => c.col));
    while (taken.has(it.col)) it.col++;
    cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.top + it.height);
  }
  if (cluster.length) flush();
  return items;
}

interface Props {
  start: Date;
  days: number;
  events: CalEvent[];
  proposals: ProposedBlock[];
  settings: Settings;
  projects: ProjectMap;
  litTaskId: string | null;
  onHoverTask: (id: string | null) => void;
  onOpenEvent: (e: CalEvent) => void;
  onNewEvent: (start: Date) => void;
  onMoveEvent: (id: string, start: Date, minutes: number) => void;
  onDropTask: (taskId: string, start: Date, minutes: number) => void;
  onDropProposal: (p: ProposedBlock) => void;
  /** Tick a task block off (finishing its tasks), or take the tick back. */
  onToggleBlockDone: (e: CalEvent) => void;
  /** Make an event or block longer or shorter by dragging its bottom edge. */
  onResizeEvent: (id: string, start: Date, minutes: number) => void;
}

/** Working hours on `day` as [start, end) instants, from per-day hours or the weekly range. */
function workingSpans(settings: Settings, day: Date): [Date, Date][] {
  const weekday = isoWeekday(day);
  return workRanges(settings)
    .filter((r) => r.days.includes(weekday))
    .map((r) => [atTime(day, r.start), atTime(day, r.end)] as [Date, Date])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0].getTime() - b[0].getTime());
}

export function Calendar(props: Props) {
  const { start, days, events, proposals, settings } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => new Date());
  const [dropAt, setDropAt] = useState<{ day: number; top: number; height: number } | null>(null);
  /** A bottom edge being dragged: which event, and its height so far. */
  const [resizing, setResizing] = useState<{ id: string; height: number } | null>(null);
  const resizingRef = useRef(false);

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);

  // Scroll to an hour before the earliest work starts on any day.
  const workStartH = Math.min(...workRanges(settings).map((r) => parseInt(r.start, 10) + parseInt(r.start.slice(3), 10) / 60), 24) % 24;

  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = Math.max(0, (workStartH - 1) * HOUR_H - 14);
  }, [workStartH]);

  const columns = useMemo(
    () =>
      Array.from({ length: days }, (_, i) => {
        const day = addDays(start, i);
        const t0 = day.getTime();
        const t1 = addDays(day, 1).getTime(); // 23 or 25 hours on DST days
        const inDay = (s: string, e: string) => Date.parse(e) > t0 && Date.parse(s) < t1;
        return {
          day,
          allDay: events.filter((e) => e.allDay && inDay(e.startAt, e.endAt)),
          placed: place(
            day,
            new Date(t1),
            events.filter((e) => inDay(e.startAt, e.endAt)),
            proposals.filter((p) => inDay(p.startAt, p.endAt)),
          ),
        };
      }),
    [start, days, events, proposals],
  );

  const hasAllDay = columns.some((c) => c.allDay.length);

  const timeAt = (day: Date, clientY: number, el: HTMLElement, offsetMin = 0, snap = SNAP) => {
    const y = clientY - el.getBoundingClientRect().top;
    const minutes = Math.round(((y / HOUR_H) * 60 - offsetMin) / snap) * snap;
    return new Date(day.getTime() + Math.max(0, Math.min(minutes, 24 * 60 - SNAP)) * 60_000);
  };

  return (
    <div className="cal">
      <div className="cal-head" style={{ gridTemplateColumns: `var(--gutter) repeat(${days}, minmax(0, 1fr))` }}>
        <div />
        {columns.map(({ day }) => (
          <div key={day.getTime()} className={`cal-day-name${sameDay(day, now) ? ' is-today' : ''}`}>
            <span>{fmtWeekday(day)}</span>
            <b>{dayOfMonth(day)}</b>
          </div>
        ))}
        {currentZone() !== browserZone && (
          <div className="cal-zone" title="Planner plans in this timezone. Change it in Settings.">
            Times in {currentZone().replace(/_/g, ' ')}
          </div>
        )}
        {hasAllDay && (
          <>
            <div className="cal-allday-label">all day</div>
            {columns.map(({ day, allDay }) => (
              <div key={day.getTime()} className="cal-allday">
                {allDay.map((e) => (
                  <button key={e.id} className="chip-allday" onClick={() => props.onOpenEvent(e)}>
                    {e.title}
                  </button>
                ))}
              </div>
            ))}
          </>
        )}
      </div>

      <div className="cal-scroll" ref={scroller}>
        <div className="cal-body" style={{ gridTemplateColumns: `var(--gutter) repeat(${days}, minmax(0, 1fr))`, height: 24 * HOUR_H }}>
          <div className="cal-hours" aria-hidden="true">
            {Array.from({ length: 23 }, (_, h) => (
              <span key={h} style={{ top: (h + 1) * HOUR_H }}>
                {fmtHour(h + 1)}
              </span>
            ))}
          </div>

          {columns.map(({ day, placed }, di) => {
            const isToday = sameDay(day, now);
            const toY = (d: Date) => ((d.getTime() - day.getTime()) / 3600_000) * HOUR_H;
            // Shade what's outside working hours: the gaps before, between and after the spans.
            const off: [number, number][] = [];
            let edge = 0;
            for (const [a, b] of workingSpans(settings, day)) {
              if (toY(a) > edge) off.push([edge, toY(a)]);
              edge = Math.max(edge, toY(b));
            }
            if (edge < 24 * HOUR_H) off.push([edge, 24 * HOUR_H]);
            return (
              <div
                key={day.getTime()}
                className="cal-col"
                style={{ backgroundSize: `100% ${HOUR_H}px` }}
                onClick={(ev) => {
                  if (ev.target === ev.currentTarget) props.onNewEvent(timeAt(day, ev.clientY, ev.currentTarget, 15, 30));
                }}
                onDragOver={(ev) => {
                  const d = drag.current;
                  if (!d) return;
                  ev.preventDefault();
                  const at = timeAt(day, ev.clientY, ev.currentTarget, d.kind === 'event' ? d.grabMin : 0);
                  setDropAt({ day: di, top: ((at.getTime() - day.getTime()) / 3600_000) * HOUR_H, height: (d.minutes / 60) * HOUR_H });
                }}
                onDragLeave={() => setDropAt(null)}
                onDrop={(ev) => {
                  const d = drag.current;
                  drag.current = null;
                  setDropAt(null);
                  if (!d) return;
                  ev.preventDefault();
                  const at = timeAt(day, ev.clientY, ev.currentTarget, d.kind === 'event' ? d.grabMin : 0);
                  if (d.kind === 'task') props.onDropTask(d.id, at, d.minutes);
                  else props.onMoveEvent(d.id, at, d.minutes);
                }}
              >
                {off.map(([top, bottom]) => (
                  <div key={top} className="cal-off" style={{ top, height: bottom - top }} />
                ))}

                {placed.map((it) => {
                  const style = {
                    top: it.top,
                    height: (resizing?.id === it.key ? resizing.height : it.height) - 2,
                    left: `calc(${(it.col / it.cols) * 100}% + 2px)`,
                    width: `calc(${100 / it.cols}% - 5px)`,
                  };
                  const short = it.height < 40;
                  const range = `${fmtTime(it.startsAt)} to ${fmtTime(it.endsAt)}`;
                  if (it.proposal) {
                    const p = it.proposal;
                    const pProject = p.projectId ? props.projects.get(p.projectId) : undefined;
                    return (
                      <div
                        key={it.key}
                        className={`block is-proposed${p.late ? ' is-late' : ''}${short ? ' is-short' : ''}${pProject ? ' has-project' : ''}`}
                        style={{ ...style, ...projectStyle(pProject) }}
                        title={p.outsideWindow ? `${p.title}: outside ${pProject?.name ?? 'the project'}'s hours, which were full` : undefined}
                      >
                        <span className="block-title">{p.title}</span>
                        {!short && <span className="block-time">{p.late ? `${range}, after it is due` : range}</span>}
                        <button className="block-x" aria-label={`Drop the proposed block for ${p.title}`} onClick={() => props.onDropProposal(p)}>
                          ×
                        </button>
                      </div>
                    );
                  }
                  const e = it.event!;
                  const minutes = Math.round((Date.parse(e.endAt) - Date.parse(e.startAt)) / 60_000);
                  const isTask = !!e.taskId || e.taskIds.length > 0;
                  const eProject = e.projectId ? props.projects.get(e.projectId) : undefined;
                  const lit = !!props.litTaskId && (e.taskId === props.litTaskId || e.taskIds.includes(props.litTaskId));
                  const checkable = isTask && e.source === 'local' && it.height >= 24;
                  const unmarked = isTask && e.source === 'local' && !e.outcome && Date.parse(e.endAt) <= now.getTime();
                  const state = e.outcome === 'done' ? ' is-done' : e.outcome === 'missed' ? ' is-missed' : unmarked ? ' is-unmarked' : '';
                  const shownFree = !isTask && (e.free || e.calendarFree);
                  const status = e.outcome === 'done' ? ', done' : e.outcome === 'missed' ? ', missed' : unmarked ? ', did it happen?' : shownFree ? ', shown as free' : '';
                  return (
                    <div
                      key={it.key}
                      role="button"
                      tabIndex={0}
                      aria-label={`${e.title}, ${range}${status}`}
                      className={`block ${isTask ? 'is-task' : 'is-event'}${short ? ' is-short' : ''}${lit ? ' is-lit' : ''}${eProject ? ' has-project' : ''}${checkable ? ' has-check' : ''}${shownFree ? ' is-free' : ''}${state}`}
                      style={{ ...style, ...projectStyle(eProject) }}
                      onKeyDown={(ev) => {
                        if (ev.target !== ev.currentTarget || (ev.key !== 'Enter' && ev.key !== ' ')) return;
                        ev.preventDefault();
                        props.onOpenEvent(e);
                      }}
                      draggable={e.source !== 'device'}
                      title={`${e.title}, ${range}${status}`}
                      onDragStart={(ev) => {
                        if (resizingRef.current) return ev.preventDefault();
                        const grabMin = ((ev.clientY - ev.currentTarget.getBoundingClientRect().top) / HOUR_H) * 60;
                        drag.current = { kind: 'event', id: e.id, minutes, grabMin };
                        ev.dataTransfer.setData('text/plain', e.title);
                        ev.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragEnd={() => {
                        drag.current = null;
                        setDropAt(null);
                      }}
                      onMouseEnter={() => isTask && props.onHoverTask(e.taskId ?? e.taskIds[0])}
                      onMouseLeave={() => isTask && props.onHoverTask(null)}
                      onClick={() => props.onOpenEvent(e)}
                    >
                      {checkable && (
                        <button
                          className="block-check"
                          aria-label={e.outcome === 'done' ? `Mark ${e.title} not done` : `Mark ${e.title} done`}
                          aria-pressed={e.outcome === 'done'}
                          title={e.outcome === 'done' ? 'Mark not done' : 'Mark done'}
                          draggable={false}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            props.onToggleBlockDone(e);
                          }}
                        >
                          {e.outcome === 'done' ? '✓' : ''}
                        </button>
                      )}
                      <span className="block-title">{e.title}</span>
                      {!short && <span className="block-time">{e.outcome === 'missed' ? `${range} · missed` : range}</span>}
                      {e.source !== 'device' && !e.allDay && (
                        <span
                          className="block-resize"
                          aria-hidden="true"
                          title="Drag to change the length"
                          onClick={(ev) => ev.stopPropagation()}
                          onPointerDown={(ev) => {
                            ev.stopPropagation();
                            ev.preventDefault();
                            resizingRef.current = true;
                            const handle = ev.currentTarget;
                            handle.setPointerCapture(ev.pointerId);
                            const y0 = ev.clientY;
                            const h0 = it.height;
                            const snapped = (y: number) => Math.max((SNAP / 60) * HOUR_H, Math.round((h0 + y - y0) / ((SNAP / 60) * HOUR_H)) * ((SNAP / 60) * HOUR_H));
                            const move = (m: PointerEvent) => setResizing({ id: it.key, height: snapped(m.clientY) });
                            const up = (m: PointerEvent) => {
                              handle.removeEventListener('pointermove', move);
                              handle.removeEventListener('pointerup', up);
                              setResizing(null);
                              setTimeout(() => (resizingRef.current = false));
                              const newMin = Math.round((snapped(m.clientY) / HOUR_H) * 60);
                              if (newMin !== minutes) props.onResizeEvent(e.id, new Date(e.startAt), newMin);
                            };
                            handle.addEventListener('pointermove', move);
                            handle.addEventListener('pointerup', up);
                          }}
                        />
                      )}
                    </div>
                  );
                })}

                {dropAt?.day === di && <div className="cal-drop" style={{ top: dropAt.top, height: dropAt.height }} />}
                {isToday && <div className="cal-now" style={{ top: ((now.getTime() - day.getTime()) / 3600_000) * HOUR_H }} />}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
