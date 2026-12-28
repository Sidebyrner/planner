import type { PaceLevel, Project, ProjectColor, UsualWeek, YearAnswer, YearArea, YearDate, YearItem, YearPlan, YearSuggestion, YearWeek } from '../shared/types.js';
import { addDays, checkWeek, count, day, daysBetween, daysOf, mondayOf, type GoalFit, type WeekRoom } from './yearLimits.js';
import { slugTag } from './store.js';

/**
 * Planner's own first draft of a year, and its suggestions. Rules only, no AI. Everything here
 * comes from an answer, a project or the calendar and says which: a suggestion that can't give
 * its reason is never shown (see `suggest`).
 */

/** Everything the questions, the draft and the limits look at, read once. */
export interface YearContext {
  year: number;
  /** Local day. */
  today: string;
  plan: YearPlan;
  usual: UsualWeek & { basis: 'yours' | 'calendar' | 'assumed' };
  usualYearMin: number;
  usualOpenMin: number;
  everydayMin: number;
  factor: { factor: number; basis: 'cautious' | 'yours'; tasks: number };
  /** Yours if you've said, else drafted from your projects. */
  areas: YearArea[];
  areasSaved: boolean;
  answers: Map<string, YearAnswer>;
  items: YearItem[];
  dates: YearDate[];
  projects: Project[];
  weeks: string[];
  rooms: WeekRoom[];
  /** Days away or resting. */
  off: Set<string>;
  /** Levels in force: painted ones, else the draft's. */
  level: (areaId: string, week: string) => PaceLevel;
  painted: (areaId: string, week: string) => boolean;
  limits: YearWeek[];
  fits: Map<string, GoalFit>;
  /** There's a calendar to look at. */
  hasCalendar: boolean;
  /** Free half hours and hours this week, for a first step. */
  openings: (minutes: number, max: number) => { startAt: string; endAt: string; words: string; because: string }[];
}

// ---- words

/** "12 to 18 April", "28 March to 3 April", "5 May". */
export function spanWords(startDate: string, endDate: string): string {
  const a = day(startDate);
  const b = day(endDate);
  if (startDate === endDate) return a.toFormat('d LLLL');
  return a.month === b.month && a.year === b.year ? `${a.day} to ${b.toFormat('d LLLL')}` : `${a.toFormat('d LLLL')} to ${b.toFormat('d LLLL')}`;
}
export const dateWords = (date: string) => day(date).toFormat('d LLLL');

/** What someone typed or said, as short pieces: "Dancing, my sister and long walks." → three. */
export function phrases(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return value
    .split(/[\n,;.!?•]+|\s+and\s+/i)
    .map((p) => p.replace(/^[\s\-*]+/, '').replace(/^(also|then|just|more|having|being)\s+/i, '').trim())
    .filter((p) => p.length > 1 && p.length <= 60)
    .slice(0, 8);
}

/** One idea per line, bullets and boxes taken off. */
export function splitIdeas(value: unknown): string[] {
  const lines = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : typeof value === 'string' ? value.split(/\n+/) : [];
  const seen = new Set<string>();
  return lines
    .map((l) => l.replace(/^\s*(?:[-*•]|\[[ x]?\]|\d+[.)])\s*/i, '').replace(/\s+/g, ' ').trim().slice(0, 200))
    .filter((l) => l && !seen.has(l.toLowerCase()) && seen.add(l.toLowerCase()))
    .slice(0, 100);
}

const said = (ctx: YearContext, key: string): string[] => {
  const a = ctx.answers.get(key);
  return a && !a.skipped ? phrases(a.value) : [];
};

/** At most three, and only ones with a reason. */
export function suggest(list: (YearSuggestion | null | undefined)[]): YearSuggestion[] {
  const seen = new Set<string>();
  return list
    .filter((s): s is YearSuggestion => !!s && !!s.because.trim() && !seen.has(s.title.toLowerCase()) && !!seen.add(s.title.toLowerCase()))
    .slice(0, 3);
}

// ---- areas

interface AreaKind {
  name: string;
  color: ProjectColor;
  emoji: string;
  words: RegExp;
}
/** Plain starting areas, and the words that point at each. */
const AREA_KINDS: AreaKind[] = [
  { name: 'Making', color: 'indigo', emoji: '🛠️', words: /\b(build|make|making|write|writing|draw|drawing|music|song|guitar|piano|photo\w*|film|video|app|code|coding|blog|craft\w*|knit\w*|sew\w*|wood\w*|pott\w*|ceramics?|record|launch|design|art|book)\b/i },
  { name: 'Body', color: 'green', emoji: '🌿', words: /\b(run|running|swim\w*|gym|lift\w*|climb\w*|yoga|bike|biking|cycl\w*|race|marathon|\d+k|sleep\w*|stretch\w*|walk\w*|hik\w*|trail|sail\w*|surf\w*|ski\w*|danc\w*|health\w*|doctor|dentist|train|training|sport\w*|fit|fitness|outside|outdoors)\b/i },
  { name: 'Home', color: 'amber', emoji: '🏡', words: /\b(home|house|garden\w*|raised beds?|paint\w*|kitchen|bathroom|repair\w*|clean\w*|declutter\w*|shed|garage|roof|yard|plant\w*|furniture|cook\w*|loft|attic|basement|fence|gutters?)\b/i },
  { name: 'People', color: 'rose', emoji: '💬', words: /\b(friends?|family|mum|mom|dad|parents?|gran\w*|nan|aunt\w*|uncle|cousins?|kids?|daughter|son|sister|brother|wife|husband|partner|party|birthday|wedding|visit\w*|dinner|neighbou?rs?|people)\b/i },
  { name: 'Work', color: 'slate', emoji: '💼', words: /\b(work|job|career|promotion|clients?|business|shop|sales|shifts?|office)\b/i },
  { name: 'Learning', color: 'violet', emoji: '📚', words: /\b(learn\w*|course|language|study\w*|read|reading|class|classes|degree)\b/i },
  { name: 'Money', color: 'teal', emoji: '🪙', words: /\b(money|sav(e|ing)|debt|budget|tax\w*|invest\w*|mortgage)\b/i },
];
const FIRST_AREAS = ['Making', 'Body', 'Home', 'People'];

export const areaId = (name: string) => `area-${slugTag(name) || 'other'}`;

/** The kind most of the words point at. On a tie a person wins ("Write to gran" is about gran). */
const kindFor = (text: string, among: AreaKind[] = AREA_KINDS): AreaKind | null => {
  const score = (k: AreaKind) => (text.match(new RegExp(k.words.source, 'gi')) ?? []).length + (k.name === 'People' ? 0.5 : 0);
  const best = [...among].sort((a, b) => score(b) - score(a))[0];
  return best && score(best) >= 1 ? best : null;
};

/** Steady for a new area: together they ask for just over half of an ordinary week's room. */
export function steadyFor(usualYearMin: number, areas: number): number {
  const each = (usualYearMin * 0.55) / Math.max(1, areas);
  return Math.min(300, Math.max(60, Math.round(each / 30) * 30));
}

/** Areas drafted from the projects there are, filled out to four with plain ones. */
export function draftAreas(projects: Project[], usualYearMin: number): { areas: YearArea[]; projectAreas: Map<string, string>; because: string } {
  const names: string[] = [];
  const projectAreas = new Map<string, string>();
  for (const p of projects) {
    const kind = kindFor(`${p.name} ${p.tag}`);
    if (!kind) continue;
    projectAreas.set(p.id, areaId(kind.name));
    if (!names.includes(kind.name)) names.push(kind.name);
  }
  const fromProjects = names.length;
  names.splice(5);
  for (const n of FIRST_AREAS) if (names.length < 4 && !names.includes(n)) names.push(n);
  const steadyMin = steadyFor(usualYearMin, names.length);
  const areas = names.map((name, i): YearArea => {
    const k = AREA_KINDS.find((x) => x.name === name)!;
    return { id: areaId(name), name, color: k.color, emoji: k.emoji, sortOrder: i, archived: false, steadyMin };
  });
  for (const [p, a] of projectAreas) if (!areas.some((x) => x.id === a)) projectAreas.delete(p);
  return { areas, projectAreas, because: fromProjects ? 'Drafted from your projects.' : 'Four plain ones to start from.' };
}

const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[a-z]{4,}/g) ?? []);

/** Which area an idea sounds like: one of your own names first, then plain words. */
export function guessArea(text: string, areas: YearArea[], projects: Project[] = []): YearArea | null {
  const have = wordsOf(text);
  const shares = (name: string) => [...wordsOf(name)].some((w) => have.has(w));
  const named = areas.find((a) => shares(a.name));
  if (named) return named;
  const project = projects.find((p) => p.areaId && shares(p.name));
  if (project) return areas.find((a) => a.id === project.areaId) ?? null;
  const kind = kindFor(text, AREA_KINDS.filter((k) => areas.some((a) => a.name.toLowerCase() === k.name.toLowerCase())));
  return kind ? areas.find((a) => a.name.toLowerCase() === kind.name.toLowerCase())! : null;
}

// ---- the pace

const quarterOf = (date: string) => Math.ceil(day(date).month / 3);

export interface PaceDraft {
  levels: Map<string, PaceLevel>;
  /** At most three plain lines about the shape of it. */
  lines: string[];
}
export const paceKey = (area: string, week: string) => `${area}|${week}`;

/**
 * A pace for every area in every week. Steady to start with, two lighter weeks a season (the
 * ones with least room), a quiet week whenever you're mostly away, and one season on Push for
 * what you said you want more of. Nothing is ever drafted past the limits.
 */
export function draftPace(ctx: Pick<YearContext, 'year' | 'today' | 'plan' | 'areas' | 'answers' | 'weeks' | 'rooms' | 'projects'>, lighter = 0): PaceDraft {
  const { areas, weeks, rooms } = ctx;
  const levels = new Map<string, PaceLevel>();
  const set = (week: string, level: PaceLevel) => areas.forEach((a) => levels.set(paceKey(a.id, week), level));
  const room = new Map(rooms.map((r) => [r.weekStart, r]));
  const thisWeek = mondayOf(ctx.today);
  // A week belongs to the season its Thursday is in, so the boundary weeks land in this year.
  const seasonOf = (week: string) => {
    const mid = addDays(week, 3);
    return mid < `${ctx.year}-01-01` ? 1 : mid > `${ctx.year}-12-31` ? 4 : quarterOf(mid);
  };
  const hear = (key: string) => {
    const a = ctx.answers.get(key);
    return a && !a.skipped ? phrases(a.value) : [];
  };
  const match = (key: string) => {
    const out: { area: YearArea; phrase: string }[] = [];
    for (const phrase of hear(key)) {
      const area = guessArea(phrase, areas, ctx.projects);
      if (area && !out.some((o) => o.area.id === area.id)) out.push({ area, phrase });
    }
    return out;
  };
  const drained = match('drain');
  const wanted = match('more').filter((m) => !drained.some((d) => d.area.id === m.area.id));

  const light = new Set<string>();
  for (let q = 1; q <= 4; q++) {
    [...weeks]
      .filter((w) => seasonOf(w) === q)
      .sort((a, b) => room.get(b)!.daysOff - room.get(a)!.daysOff || room.get(a)!.yearMin - room.get(b)!.yearMin || b.localeCompare(a))
      .slice(0, lighter ? 4 : 2)
      .forEach((w) => light.add(w));
  }
  for (const w of weeks) set(w, room.get(w)!.daysOff >= 4 ? 0 : light.has(w) || lighter > 1 ? 1 : 2);
  for (const d of drained) for (const w of weeks) if (levels.get(paceKey(d.area.id, w)) === 2) levels.set(paceKey(d.area.id, w), 1);

  // One season each on Push, for the first areas you want more of.
  const lines = [lighter ? 'Four lighter weeks each season.' : 'Two lighter weeks each season.'];
  const seasons = [1, 2, 3, 4].filter((q) => weeks.filter((w) => w >= thisWeek && seasonOf(w) === q).length >= 8);
  if (!lighter) {
    wanted.slice(0, Math.min(ctx.plan.maxPush, seasons.length)).forEach((m, i) => {
      const q = seasons[Math.min(seasons.length - 1, i + (seasons.length > 2 ? 1 : 0))];
      const mine = weeks.filter((w) => w >= thisWeek && seasonOf(w) === q && levels.get(paceKey(m.area.id, w)) === 2).slice(2, 8);
      mine.forEach((w) => levels.set(paceKey(m.area.id, w), 3));
      if (mine.length && lines.length < 2) lines.push(`${m.area.name} gets a push from ${dateWords(mine[0])}, since you want more ${m.phrase}.`);
    });
  }
  if (lines.length < 2) lines.push('Room for six small adventures.');
  lines.push(`No more than ${count(ctx.plan.maxPush, 'area')} on Push at once.`);

  // Never past the limits: ease the biggest ask first until the week fits.
  for (const w of weeks) {
    for (let guard = areas.length * 3; guard > 0; guard--) {
      const level = (id: string) => levels.get(paceKey(id, w))!;
      if (checkWeek({ yearMin: room.get(w)!.yearMin, areas, level, maxPush: ctx.plan.maxPush }).fits) break;
      const top = [...areas].sort((a, b) => level(b.id) - level(a.id) || b.steadyMin - a.steadyMin)[0];
      levels.set(paceKey(top.id, w), Math.max(0, level(top.id) - 1) as PaceLevel);
    }
  }
  return { levels, lines };
}

// ---- suggestions

interface Spark {
  words: RegExp;
  big: string;
  small: string[];
  habit: string;
}
/** Things to do with something you like. The reason is always your own words. */
const SPARKS: Spark[] = [
  { words: /\b(swim\w*|water|lake|sea|ocean|beach)\b/i, big: 'Swim a distance you have never swum', small: ['Swim somewhere wild', 'Watch the sun come up over water'], habit: 'One swim a week' },
  { words: /\b(run|running|race|jog\w*)\b/i, big: 'Finish a race you would be nervous to enter', small: ['Run a trail you have never been on', 'Enter a fun run with a friend'], habit: 'Ten easy minutes of running, three times a week' },
  { words: /\b(climb\w*|boulder\w*|mountain\w*)\b/i, big: 'Climb something with a view at the top', small: ['Climb somewhere new', 'Get to a summit before breakfast'], habit: 'Ten minutes of stretching after climbing' },
  { words: /\b(walk\w*|hik\w*|outside|outdoors|nature|trail\w*|garden\w*|woods|fresh air)\b/i, big: 'Walk a long trail over a weekend', small: ['See a sunrise from a hill', 'Walk somewhere you have only driven past', 'Sleep outside for one night'], habit: 'Ten minutes outside before lunch' },
  { words: /\b(cook\w*|food|bak\w*|dinner\w*)\b/i, big: 'Cook a feast for everyone you like', small: ['Cook a dish from a country you have never been to', 'Eat somewhere with no menu in your language'], habit: 'Cook one new thing a week' },
  { words: /\b(friends?|family|sister|brother|mum|mom|dad|kids?|people|partner|wife|husband)\b/i, big: 'Bring everyone together for a weekend', small: ['A day out with someone you miss', 'A phone-free dinner with old friends'], habit: 'Call one person every Sunday' },
  { words: /\b(music|guitar|piano|sing\w*|concerts?|gigs?)\b/i, big: 'Play a set in front of people', small: ['See a band you know nothing about', 'Learn one song and play it for someone'], habit: 'Fifteen minutes of playing, most days' },
  { words: /\b(writ\w*|draw\w*|art|paint\w*|photo\w*|mak\w*|build\w*|creat\w*|craft\w*)\b/i, big: 'Make one thing and show it to people', small: ['Spend a day making something with your hands', 'Visit a studio or a workshop'], habit: 'Twenty minutes of making, twice a week' },
  { words: /\b(read\w*|books?|learn\w*)\b/i, big: 'Learn something well enough to teach it', small: ['A day in a library you have never visited', 'Take a one-day class'], habit: 'Ten pages before bed' },
  { words: /\b(travel\w*|trips?|places|explor\w*)\b/i, big: 'Go somewhere that scares you a little', small: ['Take a train to a town you have never seen', 'Spend a night within an hour of home'], habit: 'Plan one small outing a month' },
  { words: /\b(sleep\w*|rest\w*|quiet|calm|slow\w*|alone)\b/i, big: 'Take one whole week with nothing in it', small: ['A night away on your own', 'A whole day with no plans'], habit: 'Screens off by ten' },
];
const DRAINS: { words: RegExp; habit: string }[] = [
  { words: /\b(phone|scroll\w*|screens?|social media|news|email\w*)\b/i, habit: 'Phone in another room after nine' },
  { words: /\b(tired|sleep|late nights?|exhaust\w*)\b/i, habit: 'Lights out by eleven on work nights' },
  { words: /\b(mess|clutter|chores?|clean\w*|dishes)\b/i, habit: 'Ten minutes of tidying after dinner' },
  { words: /\b(work\w*|shifts?|meetings?|office|job)\b/i, habit: 'Half an hour of nothing after work' },
  { words: /\b(money|bills?|spending)\b/i, habit: 'Look at the money for ten minutes on Fridays' },
];

const spark = (phrase: string) => SPARKS.find((s) => s.words.test(phrase));
const quote = (phrase: string) => `“${phrase}”`;

/** What you like, with where you said it. "Energy" first: it's the surest sign. */
function likes(ctx: YearContext): { phrase: string; because: string; spark: Spark | undefined }[] {
  const seen = new Set<string>();
  return [
    ...said(ctx, 'energy').map((phrase) => ({ phrase, because: `You said ${quote(phrase)} gave you energy.` })),
    ...said(ctx, 'more').map((phrase) => ({ phrase, because: `You said you want more ${quote(phrase)}.` })),
  ]
    .filter((l) => !seen.has(l.phrase.toLowerCase()) && seen.add(l.phrase.toLowerCase()))
    .map((l) => ({ ...l, spark: spark(l.phrase) }));
}

export function bigIdeas(ctx: YearContext): YearSuggestion[] {
  const ideas = ctx.items.filter((i) => i.kind !== 'date' && i.kind !== 'off' && (i.status === 'this_year' || i.status === 'idea'));
  return suggest([
    ...likes(ctx).filter((l) => l.spark).map((l) => ({ title: l.spark!.big, because: l.because, value: { title: l.spark!.big, why: l.because } })),
    ...ideas.map((i) => ({ title: i.title, because: 'It’s on the list you made.', value: { title: i.title, why: 'It’s on the list you made.', itemId: i.id } })),
    ...likes(ctx).filter((l) => !l.spark).map((l) => ({ title: `One big day of ${l.phrase}`, because: l.because, value: { title: `One big day of ${l.phrase}`, why: l.because } })),
  ]);
}

export function habitIdeas(ctx: YearContext): YearSuggestion[] {
  const drains = said(ctx, 'drain').map((phrase) => {
    const d = DRAINS.find((x) => x.words.test(phrase));
    return d && { title: d.habit, because: `You said ${quote(phrase)} drained you.` };
  });
  const good = likes(ctx).map((l) => l.spark && { title: l.spark.habit, because: l.because });
  // One from what helps, one from what drains, then whatever's left.
  return suggest([good[0], drains[0], ...good.slice(1), ...drains.slice(1)].map((s) => (s ? { ...s, value: { title: s.title, why: s.because } } : null)));
}

/** The two months an adventure's spot covers: 1 = January and February. */
export const adventureMonths = (slot: number) => [slot * 2 - 1, slot * 2];
export const slotOf = (date: string) => Math.ceil(day(date).month / 2);

/** Free weekends in a spot: not away, not already over. */
function openWeekends(ctx: YearContext, slot: number): { startDate: string; endDate: string }[] {
  const months = adventureMonths(slot);
  const taken = new Set(ctx.items.filter((i) => i.startDate && i.status !== 'let_go').flatMap((i) => daysOf({ startDate: i.startDate!, endDate: i.endDate ?? i.startDate! })));
  return ctx.weeks
    .map((w) => ({ startDate: addDays(w, 5), endDate: addDays(w, 6) }))
    .filter((s) => s.startDate > ctx.today && day(s.startDate).year === ctx.year && months.includes(day(s.startDate).month) && months.includes(day(s.endDate).month))
    .filter((s) => ![s.startDate, s.endDate].some((d) => ctx.off.has(d) || taken.has(d)));
}

export function adventureIdeas(ctx: YearContext, slot: number): YearSuggestion[] {
  const open = openWeekends(ctx, slot);
  const when = (i: number) => open[Math.min(open.length - 1, Math.floor(((i + 1) * open.length) / 4))];
  const looks = ctx.hasCalendar ? 'looks open' : 'has nothing planned yet';
  const mine = likes(ctx).flatMap((l) => (l.spark ? [{ title: l.spark.small[slot % l.spark.small.length], because: l.because }] : []));
  const plain = [
    { title: 'Go somewhere new within an hour of home', because: '' },
    { title: 'Say yes to one thing you would normally skip', because: '' },
  ];
  return suggest(
    [...mine, ...(open.length ? plain : [])].slice(0, 3).map((s, i) => {
      const w = when(i);
      const because = [s.because, w ? `${spanWords(w.startDate, w.endDate)} ${looks}.` : ''].filter(Boolean).join(' ');
      return { title: s.title, because, value: { title: s.title, why: because, ...(w ?? {}) } };
    }),
  );
}

/** Three weeks to rest, each in the middle of the longest stretch without a break. */
export function restIdeas(ctx: YearContext): YearSuggestion[] {
  const breaks = spansOf(ctx.off).filter((s) => daysBetween(s.startDate, s.endDate) >= 2);
  const from = ctx.today > `${ctx.year}-01-01` ? ctx.today : `${ctx.year}-01-01`;
  const end = `${ctx.year}-12-31`;
  const picks: { startDate: string; endDate: string; weeks: number; before: string | null }[] = [];
  for (let n = 0; n < 3; n++) {
    const taken = [...breaks, ...picks].filter((b) => b.endDate >= from && b.startDate <= end).sort((a, b) => a.startDate.localeCompare(b.startDate));
    const edges = [{ startDate: from, endDate: addDays(from, -1) }, ...taken, { startDate: addDays(end, 1), endDate: end }];
    let best: { start: string; days: number } | null = null;
    for (let i = 1; i < edges.length; i++) {
      const start = addDays(edges[i - 1].endDate, 1);
      const days = daysBetween(start, edges[i].startDate);
      if (!best || days > best.days) best = { start, days };
    }
    if (!best || best.days < 35) break;
    const middle = mondayOf(addDays(best.start, Math.floor(best.days / 2)));
    const startDate = middle >= best.start ? middle : addDays(middle, 7);
    picks.push({ startDate, endDate: addDays(startDate, 6), weeks: 0, before: null });
  }
  const clear = ctx.hasCalendar ? 'Nothing big is on your calendar that week' : 'You haven’t told me about any plans that week';
  const all = [...breaks, ...picks].sort((a, b) => a.startDate.localeCompare(b.startDate));
  return suggest(
    picks
      .sort((a, b) => a.startDate.localeCompare(b.startDate))
      .map((p) => {
        const earlier = all.filter((b) => b.endDate < p.startDate && b.endDate >= from).at(-1);
        const weeks = Math.round(daysBetween(earlier ? earlier.endDate : from, p.startDate) / 7);
        const since = earlier ? 'since your last break' : ctx.today < from ? 'into the year' : 'from now';
        return {
          title: spanWords(p.startDate, p.endDate),
          because: `${clear}, and it’s ${count(weeks, 'week')} ${since}.`,
          value: [{ title: 'Time off', startDate: p.startDate, endDate: p.endDate }],
        };
      }),
  );
}

/** Runs of days, joined up. */
export function spansOf(days: Iterable<string>): { startDate: string; endDate: string }[] {
  const out: { startDate: string; endDate: string }[] = [];
  for (const d of [...days].sort()) {
    const last = out.at(-1);
    if (last && addDays(last.endDate, 1) === d) last.endDate = d;
    else out.push({ startDate: d, endDate: d });
  }
  return out;
}

export function firstStepIdeas(goal: YearItem): YearSuggestion[] {
  const because = goal.finishLine ? `You’ll know it’s done when: ${goal.finishLine.replace(/\.$/, '')}.` : `You chose “${goal.title}” for this year.`;
  return suggest(
    [`Make a list for: ${goal.title}`, `Look up how to start: ${goal.title}`].map((title) => ({ title, because, value: title })),
  );
}

/** Up to three to start with: the ones you want more of first, then in the order you gave them. */
export function goalPicks(ctx: YearContext): YearSuggestion[] {
  const wanted = said(ctx, 'more')
    .map((phrase) => ({ phrase, area: guessArea(phrase, ctx.areas, ctx.projects) }))
    .filter((w) => w.area);
  const list = ctx.items.filter((i) => i.status === 'this_year' && i.kind === 'goal');
  const reason = (i: YearItem) => {
    const w = wanted.find((x) => x.area!.id === i.areaId);
    return w ? `You said you want more ${quote(w.phrase)}.` : 'You put it under this year.';
  };
  const ranked = [...list].sort((a, b) => Number(reason(b).includes('more')) - Number(reason(a).includes('more')) || a.sortOrder - b.sortOrder);
  return suggest(ranked.map((i) => ({ title: i.title, because: reason(i), value: [i.id] })));
}

/**
 * The dates to give a goal that has none, from how big it is: a few afternoons get about a
 * month, a season of evenings gets thirteen weeks, anything bigger gets the rest of the year.
 * Goals in one area follow each other. YearPlans.dateGoal then gives it longer if it needs it.
 */
export function draftGoalDates(ctx: Pick<YearContext, 'year' | 'today' | 'weeks' | 'items'>, goal: Pick<YearItem, 'id' | 'areaId'>, neededMin: number): { startDate: string; endDate: string } {
  const last = `${ctx.year}-12-31`;
  const before = ctx.items
    .filter((i) => i.id !== goal.id && i.kind === 'goal' && i.status === 'this_year' && i.areaId && i.areaId === goal.areaId && i.endDate)
    .map((i) => mondayOf(addDays(i.endDate!, 7)));
  const first = [ctx.weeks.find((w) => w > ctx.today) ?? ctx.weeks[0], ...before].sort().at(-1)!;
  const startDate = first <= addDays(last, -27) ? first : (ctx.weeks.find((w) => w > ctx.today) ?? ctx.weeks[0]);
  const weeks = neededMin <= 15 * 60 ? 5 : neededMin <= 60 * 60 ? 13 : 60;
  const end = addDays(startDate, weeks * 7 - 1);
  return { startDate, endDate: end > last ? last : end };
}
