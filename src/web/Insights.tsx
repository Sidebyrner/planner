import { useEffect, useState } from 'react';
import type { Insights as Data } from '../shared/types';
import { addDays, api, fmtDuration, fmtWeekday } from './util';

/** How a week went, worked out by the server (the same numbers the apps and agents see). */
export function Insights({ onError }: { onError: (e: unknown) => void }) {
  const [week, setWeek] = useState(() => new Date());
  const [data, setData] = useState<Data | null>(null);
  useEffect(() => {
    setData(null);
    api<Data>('GET', `/insights?week=${encodeURIComponent(week.toISOString())}`).then(setData).catch(onError);
  }, [week.getTime()]);
  if (!data) return <p className="hint">Working it out…</p>;
  const max = Math.max(1, ...data.days.map((d) => d.count));
  const kept = data.blocksKept + data.blocksMissed ? Math.round((100 * data.blocksKept) / (data.blocksKept + data.blocksMissed)) : null;
  return (
    <section className="insights" aria-label="Insights">
      <div className="cal-nav">
        <button className="icon-btn" aria-label="Earlier week" onClick={() => setWeek(addDays(week, -7))}>
          ‹
        </button>
        <h2>Week of {new Date(`${data.weekStart}T12:00:00`).toLocaleDateString(undefined, { month: 'long', day: 'numeric' })}</h2>
        <button className="icon-btn" aria-label="Later week" onClick={() => setWeek(addDays(week, 7))}>
          ›
        </button>
      </div>
      <div className="stats">
        <div><b>{data.total}</b> done{data.lastWeekTotal ? <small> ({data.total - data.lastWeekTotal >= 0 ? '+' : ''}{data.total - data.lastWeekTotal} on last week)</small> : null}</div>
        <div><b>{fmtDuration(data.minutesDone)}</b> of work</div>
        <div><b>{kept === null ? '–' : `${kept}%`}</b> of blocks kept</div>
        <div><b>{data.withDue ? `${Math.round((100 * data.onTime) / data.withDue)}%` : '–'}</b> on time</div>
        <div><b>{data.streak}</b> day streak</div>
      </div>
      {data.tips.length > 0 && (
        <ul className="tips">
          {data.tips.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
      )}
      <div className="bars" role="img" aria-label="Tasks done each day">
        {data.days.map((d) => (
          <div key={d.date} className="bar">
            <span style={{ height: `${(d.count / max) * 100}%` }} />
            <small>{fmtWeekday(new Date(`${d.date}T12:00:00`))}</small>
            <small>{d.count}</small>
          </div>
        ))}
      </div>
      <h3>By project</h3>
      <table>
        <thead>
          <tr><th>Project</th><th>Done</th><th>Time</th><th>Blocks kept</th></tr>
        </thead>
        <tbody>
          {data.byProject.map((r) => (
            <tr key={r.projectId ?? 'none'}>
              <td>{r.name ?? 'No project'}</td>
              <td>{r.count}</td>
              <td>{fmtDuration(r.minutes)}</td>
              <td>{r.kept + r.missed ? `${r.kept} of ${r.kept + r.missed}` : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data.estimates.length > 0 && (
        <>
          <h3>How long things really take</h3>
          <table>
            <thead>
              <tr><th>Project</th><th>Tasks</th><th>Estimated</th><th>Actual</th><th>Usually</th></tr>
            </thead>
            <tbody>
              {data.estimates.map((e) => (
                <tr key={e.projectId ?? 'none'}>
                  <td>{e.name ?? 'No project'}</td>
                  <td>{e.tasks}</td>
                  <td>{fmtDuration(e.estimatedMin)}</td>
                  <td>{fmtDuration(e.actualMin)} ({e.ratio}×)</td>
                  <td>{fmtDuration(e.typicalMin)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
