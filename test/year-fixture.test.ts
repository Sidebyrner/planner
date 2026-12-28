import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { NOW, newPlanner, robinSays, robinsCalendar } from './year-robin.js';

/**
 * The year as the server really sends it, saved for the Swift tests, so the apps can't drift from
 * the server unnoticed. Everyone in it is invented. After changing what the year returns on purpose:
 *   YEAR_FIXTURE=write npx vitest run test/year-fixture.test.ts
 */
const FILE = join(import.meta.dirname, '../apple/PlannerKit/Tests/PlannerKitTests/Fixtures/year-2027.json');

it('sends the apps the year they are tested with', async () => {
  const planner = robinsCalendar(newPlanner());
  const save = async (changes: unknown[]) => {
    for (const r of await planner.year.applyChanges(2027, changes, { source: 'app' }, NOW)) expect(r).toMatchObject({ ok: true });
  };
  for (let i = 0; i < 60; i++) {
    const q = planner.year.view(2027, NOW).next;
    if (!q) break;
    const calendar = q.step === 'book' || q.step === 'timeOff'; // these make events, whose ids are random
    await save([{ kind: 'answer', key: q.key, ...(calendar ? { skipped: true } : { value: robinSays(q) }) }]);
  }
  await save([
    { kind: 'pace', areaId: 'area-making', from: '2027-06-07', to: '2027-06-27', level: 3 },
    // One week with three areas on Push, so the apps have one that doesn't fit.
    ...['area-making', 'area-body', 'area-people'].map((areaId) => ({ kind: 'pace', areaId, from: '2027-10-11', level: 3 })),
    { kind: 'item', id: 'maybe-choir', type: 'goal', status: 'maybe', title: 'Try a choir', areaId: 'area-people' },
    { kind: 'item', id: 'no-shed', type: 'goal', status: 'not_this_year', title: 'Repaint the shed', areaId: 'area-home' },
    { kind: 'item', id: 'adventure-2027-4', type: 'adventure', slot: '4', title: 'Sleep under the stars', startDate: '2027-08-07', endDate: '2027-08-08' },
    { kind: 'week', weekStart: '2027-01-04', focus: 'Pottery fair stall' },
  ]);

  const now = JSON.stringify({ view: planner.year.view(2027, NOW), today: planner.year.today(NOW) }, null, 1) + '\n';
  if (process.env.YEAR_FIXTURE === 'write') {
    mkdirSync(dirname(FILE), { recursive: true });
    writeFileSync(FILE, now);
  }
  expect(JSON.parse(now)).toEqual(JSON.parse(readFileSync(FILE, 'utf8')));
});
