import type { YearQuestion } from '../src/shared/types.js';
import { createApp } from '../src/server/app.js';
import type { Planner } from '../src/server/planner.js';

/** Robin is invented: works at a garden centre, likes being outside, wants to make more things. */

export const NOW = new Date('2026-12-28T15:00:00Z'); // Monday, 10 AM in New York
const DAY = 86400_000;

/** With `fetchFn`, Google is set up and answers with it. */
export function newPlanner(dbPath = ':memory:', fetchFn?: typeof fetch) {
  const { planner } = createApp({ dbPath, auth: { secret: 'test', secureCookies: false }, google: { clientId: fetchFn && 'id', clientSecret: fetchFn && 'secret', redirectUri: 'x' }, fetchFn });
  if (!planner.getSettings().timezoneConfirmed) planner.setSettings({ timezone: 'America/New_York', timezoneConfirmed: true });
  return planner;
}

/** Shifts 9 to 5 on weekdays, a trip in March and one birthday. */
export function robinsCalendar(planner: Planner) {
  planner.createProject({ name: 'Garden' });
  planner.createProject({ name: 'Pottery' });
  for (let week = -4; week < 6; week++) {
    for (let d = 0; d < 5; d++) {
      const start = Date.parse('2026-12-28T14:00:00Z') + (week * 7 + d) * DAY;
      planner.store.createEvent({ title: 'Garden centre', startAt: new Date(start).toISOString(), endAt: new Date(start + 8 * 3600_000).toISOString(), source: 'device', externalId: `shift${week}.${d}` });
    }
  }
  planner.store.setValue('device_last_sync', { at: NOW.toISOString(), to: '2027-02-20T00:00:00Z' });
  planner.year.putDates(2027, 'device', [
    { id: 'trip', title: 'Lisbon with Sam', startDate: '2027-03-06', endDate: '2027-03-13' },
    { id: 'birthday', title: 'Sam’s birthday', startDate: '2027-02-02', endDate: '2027-02-02' },
  ]);
  return planner;
}

const SAID: Record<string, unknown> = {
  energy: 'Being outside, my sister',
  drain: 'late nights and scrolling my phone',
  more: 'dancing and making things',
  dump: ['Plant the raised beds', 'Learn to sail', 'Pottery fair stall', 'Sort the loft', 'Write to gran'],
  finish: 'The raised beds are planted.',
};

/** What Robin says to a question: their own words, else the first idea, else the main button. */
export function robinSays(q: YearQuestion): unknown {
  if (SAID[q.step] !== undefined) return SAID[q.step];
  if (['big', 'habit', 'adventure', 'firstStep'].includes(q.step) && q.suggestions[0]) return q.suggestions[0].value;
  if (q.step === 'rest' && q.suggestions[0]) return q.suggestions[0].value;
  return q.accept;
}
