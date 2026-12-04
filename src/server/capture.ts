import * as chrono from 'chrono-node';
import { DateTime } from 'luxon';
import type { Captured, Project, Recurrence } from '../shared/types.js';
import { nextOccurrence } from './recurrence.js';
import { slugTag } from './store.js';

const DURATION = /(?:\bfor\s+)?(?<![\w:.])(\d+(?:\.\d+)?)\s*(minutes?|mins?|m|hours?|hrs?|h)\b/i;
const TAG = /(?:^|\s)#([\p{L}\p{N}][\p{L}\p{N}_'’-]*)/u;
/** "+gbp": a label. Needs a letter first, so "+15" and phone numbers are left alone. */
const LABEL = /(?:^|\s)\+([\p{L}][\p{L}\p{N}_-]*)(?=\s|$)/u;
const MENTION = /(?:^|\s)@([\p{L}][\p{L}\p{N}_'’.-]*)/u;
/** "waiting on Matt", "waiting for Ryan" at the start of a line: the same as @Matt. */
const WAITING_ON = /^\s*waiting\s+(?:on|for)\s+([\p{L}][\p{L}\p{N}_'’.-]*)\s*/iu;
/** "re: Salude content" — what the line is about. */
const RE = /(?:^|\s)re:?\s+/i;
/** "check Wed", "chase Friday", "follow up Monday": the date is when to chase. */
const FOLLOW_UP_WORD = /\b(check(?:\s+in)?|chase|follow[\s-]?up|ping|nudge)(?:\s+(?:on|at))?\s*$/i;
/** Waiting tasks with no date given come back after this many days. */
const DEFAULT_FOLLOW_UP_DAYS = 2;

/** Exact tag first, then a single project whose tag or name starts with what was typed. */
export function matchProject(typed: string, projects: Project[]): Project | null {
  const slug = slugTag(typed);
  if (!slug) return null;
  const live = projects.filter((p) => !p.archived);
  const exact = live.find((p) => p.tag === slug) ?? projects.find((p) => p.tag === slug);
  if (exact) return exact;
  const prefixed = live.filter((p) => p.tag.startsWith(slug) || slugTag(p.name).startsWith(slug));
  return prefixed.length === 1 ? prefixed[0] : null;
}

/** Live projects with a word of their name or tag starting with `word` ("backsplash" -> Mr Backsplash). */
function projectsNamedBy(word: string, projects: Project[]): Project[] {
  const slug = slugTag(word);
  if (slug.length < 4) return [];
  return projects.filter(
    (p) => !p.archived && [...slugTag(p.name).split('-'), ...p.tag.split('-')].some((part) => part.startsWith(slug)),
  );
}

function cut(text: string, m: RegExpMatchArray): string {
  return (text.slice(0, m.index) + ' ' + text.slice(m.index! + m[0].length)).trim();
}
const DEADLINE_WORD = /\b(by|due|before|until)\s*$/i;

const WEEKDAYS: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };
const DAY = String.raw`(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?s?`;
const weekday = (word: string) => WEEKDAYS[word.toLowerCase().slice(0, 3)];

/** "every Monday and Thursday", "daily", "every 2 weeks", "every month on the 15th", "every weekday". */
function takeRepeat(text: string): { rule: Recurrence; rest: string } | null {
  const patterns: [RegExp, (m: RegExpMatchArray) => Recurrence | null][] = [
    [/(?:^|\s)(?:daily|every\s+day)(?=[\s,.;]|$)/i, () => ({ freq: 'daily' })],
    [/(?:^|\s)(?:every\s+(other\s+|(\d+)\s+)days)(?=[\s,.;]|$)/i, (m) => ({ freq: 'daily', interval: m[2] ? +m[2] : 2 })],
    [/(?:^|\s)(?:every\s+weekday|weekdays)(?=[\s,.;]|$)/i, () => ({ freq: 'weekly', byDay: [1, 2, 3, 4, 5] })],
    [
      new RegExp(String.raw`(?:^|\s)every\s+(other\s+|(\d+)\s+(?:weeks?\s+on\s+)?)?(${DAY}(?:\s*(?:,|and|&)\s*${DAY})*)(?=[\s,.;]|$)`, 'i'),
      (m) => {
        const days = [...m[3].matchAll(new RegExp(DAY, 'gi'))].map((d) => weekday(d[0])).filter(Boolean);
        return { freq: 'weekly', byDay: [...new Set(days)].sort(), ...(m[1] ? { interval: m[2] ? +m[2] : 2 } : {}) };
      },
    ],
    [/(?:^|\s)(?:weekly|every\s+(other\s+|(\d+)\s+)?weeks?)(?=[\s,.;]|$)/i, (m) => ({ freq: 'weekly', ...(m[1] ? { interval: m[2] ? +m[2] : 2 } : {}) })],
    [
      /(?:^|\s)(?:monthly|every\s+(other\s+|(\d+)\s+)?months?)(?:\s+on\s+the\s+(\d{1,2})(?:st|nd|rd|th)?)?(?=[\s,.;]|$)/i,
      (m) => ({ freq: 'monthly', ...(m[1] ? { interval: m[2] ? +m[2] : 2 } : {}), ...(m[3] ? { byMonthDay: [+m[3]] } : {}) }),
    ],
    [/(?:^|\s)(?:every|each)\s+(\d{1,2})(?:st|nd|rd|th)(?:\s+of\s+the\s+month)?(?=[\s,.;]|$)/i, (m) => ({ freq: 'monthly', byMonthDay: [+m[1]] })],
  ];
  for (const [re, make] of patterns) {
    const m = text.match(re);
    if (!m) continue;
    const rule = make(m);
    if (rule && (rule.byMonthDay ?? []).every((d) => d >= 1 && d <= 31)) return { rule, rest: cut(text, m) };
  }
  return null;
}

/** Levenshtein distance, for catching a mistyped #tag. */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length];
}

/** An existing tag one or two letters away from what was typed ("#kitchn" -> "kitchen"). */
function closeTag(typed: string, projects: Project[]): string | undefined {
  const slug = slugTag(typed);
  if (slug.length < 3) return undefined;
  const near = projects
    .filter((p) => !p.archived)
    .map((p) => ({ tag: p.tag, d: distance(slug, p.tag) }))
    .filter((x) => x.d > 0 && x.d <= (slug.length > 5 ? 2 : 1))
    .sort((a, b) => a.d - b.d);
  return near[0]?.tag;
}

/**
 * Several lines at once. Lines starting with "- ", "* ", "• " or "[ ]" are steps of the task
 * above them; every other line is read on its own.
 */
export function parseCaptureLines(input: string, opts: { now?: Date; timezone: string; projects?: Project[] }): Captured[] {
  const out: Captured[] = [];
  for (const raw of input.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const step = line.match(/^(?:[-*•]|\[\s?\])\s+(.+)$/);
    const last = out[out.length - 1];
    if (step && last && last.kind === 'task') {
      (last.checklist ??= []).push(step[1].trim());
      continue;
    }
    out.push(parseCapture(step ? step[1] : line, opts));
  }
  return out;
}
const LEAD_IN_WORD = /\b(on|at|from|this|next)\s*$/i;

/**
 * Turn one typed line into a task or an event.
 *
 *   "Draft proposal by Friday 2h !high"  -> task, due Friday, 2 h estimate, high priority
 *   "Call supplier Friday 2pm 30 min"    -> event, Friday 2:00-2:30 pm
 *   "Renew licence tomorrow"             -> task, due tomorrow
 *
 * A stated clock time means an event, unless it follows "by", "due" or "before".
 * Start the line with "task:" or "event:" to force either reading.
 *
 *   "Order kegs #bar 15m"            -> task in the project tagged #bar
 *   "@Sam send the invoice Friday"   -> waiting on Sam, follow up Friday
 *   "waiting on Matt re: Salude content, check Wed"
 *                                    -> waiting on Matt, project Salude (if one fits), follow up Wednesday
 */
export function parseCapture(input: string, opts: { now?: Date; timezone: string; projects?: Project[] }): Captured {
  const now = opts.now ?? new Date();
  const zone = opts.timezone;
  let text = input.trim();

  let forced: 'task' | 'event' | null = null;
  const prefix = text.match(/^(task|todo|event|meeting)\s*:\s*/i);
  if (prefix) {
    forced = /task|todo/i.test(prefix[1]) ? 'task' : 'event';
    text = text.slice(prefix[0].length);
  }

  let projectTag: string | null = null;
  const tag = text.match(TAG);
  if (tag) {
    projectTag = tag[1];
    text = cut(text, tag);
  }
  const project = projectTag ? matchProject(projectTag, opts.projects ?? []) : null;

  const labels: string[] = [];
  for (let m = text.match(LABEL); m; m = text.match(LABEL)) {
    const label = slugTag(m[1]);
    if (label && !labels.includes(label)) labels.push(label);
    text = cut(text, m);
  }

  let waitingOn: string | null = null;
  const lead = forced !== 'event' ? text.match(WAITING_ON) : null;
  if (lead) {
    waitingOn = lead[1].replace(/[.,'’-]+$/, '');
    text = text.slice(lead[0].length);
    forced = 'task';
  }
  const mention = waitingOn ? null : text.match(MENTION);
  if (mention && forced !== 'event') {
    waitingOn = mention[1].replace(/[.'’-]+$/, '');
    text = cut(text, mention);
    forced = 'task';
  }
  // "re: Salude content" names the project when one word of it fits exactly one project.
  const about = text.match(RE);
  let implied: Project | null = null;
  if (about) {
    text = cut(text, about);
    if (!projectTag) {
      const subject = text.slice(about.index).split(/[,;]|\b(?:check|chase|follow|by|due)\b/i)[0];
      const hits = new Set(
        subject
          .split(/\s+/)
          .filter((w) => w.replace(/\W/g, '').length >= 4)
          .flatMap((w) => projectsNamedBy(w, opts.projects ?? [])),
      );
      if (hits.size === 1) implied = [...hits][0];
    }
  }
  const suggestion = projectTag && !project ? closeTag(projectTag, opts.projects ?? []) : undefined;
  const tagged = {
    projectTag: projectTag ?? implied?.tag ?? null,
    projectId: project?.id ?? implied?.id ?? null,
    newProject: projectTag && !project ? slugTag(projectTag) || null : null,
    waitingOn,
    ...(labels.length ? { labels } : {}),
    ...(suggestion ? { didYouMean: suggestion } : {}),
  };

  let priority = 2;
  const pri = text.match(/(?:^|\s)(!{1,3}|!(?:high|low|urgent)|p[123]|urgent)(?=\s|$)/i);
  if (pri) {
    const token = pri[1].toLowerCase();
    // "!" is high, like "!!" and "!high": anyone typing one means it matters.
    priority = token === '!low' || token === 'p3' ? 1 : token === 'p2' ? 2 : 3;
    text = (text.slice(0, pri.index) + ' ' + text.slice(pri.index! + pri[0].length)).trim();
  }

  let estimateMin: number | null = null;
  const dur = text.match(DURATION);
  if (dur) {
    const n = parseFloat(dur[1]);
    estimateMin = Math.round(/^h/i.test(dur[2]) ? n * 60 : n);
    text = (text.slice(0, dur.index) + ' ' + text.slice(dur.index! + dur[0].length)).trim();
  }

  const ref = DateTime.fromJSDate(now, { zone });

  // "every Monday", "daily", "monthly on the 1st": a repeating task.
  const repeat = forced !== 'event' ? takeRepeat(text) : null;
  if (repeat) text = repeat.rest;

  // "start Tuesday", "starting next week", "not before the 3rd": hidden until then.
  let showFrom: string | undefined;
  const startWord = text.match(/(?:^|\s)(?:start(?:ing)?|not\s+before|after)\s+(?=\S)/i);
  if (startWord) {
    const from = text.slice(startWord.index! + startWord[0].length);
    const hit = chrono.parse(from, { instant: now, timezone: ref.offset }, { forwardDate: true })[0];
    if (hit && hit.index === 0) {
      const c = hit.start;
      showFrom = DateTime.fromObject({ year: c.get('year')!, month: c.get('month')!, day: c.get('day')! }, { zone })
        .startOf('day')
        .toUTC()
        .toISO()!;
      text = `${text.slice(0, startWord.index)} ${from.slice(hit.text.length)}`.trim();
    }
  }

  const results = chrono.parse(text, { instant: now, timezone: ref.offset }, { forwardDate: true });
  const hit = results[0];

  let when: DateTime | null = null;
  let whenEnd: DateTime | null = null;
  let hasTime = false;
  let isDeadline = false;

  if (hit) {
    const build = (c: chrono.ParsedComponents) =>
      DateTime.fromObject(
        {
          year: c.get('year')!,
          month: c.get('month')!,
          day: c.get('day')!,
          hour: c.get('hour') ?? 0,
          minute: c.get('minute') ?? 0,
        },
        { zone },
      );
    hasTime = hit.start.isCertain('hour');
    when = build(hit.start);
    if (hit.end && hit.end.isCertain('hour')) whenEnd = build(hit.end);

    let before = text.slice(0, hit.index);
    const after = text.slice(hit.index + hit.text.length);
    if (FOLLOW_UP_WORD.test(before)) {
      before = before.replace(FOLLOW_UP_WORD, '');
    } else if (DEADLINE_WORD.test(before)) {
      isDeadline = true;
      before = before.replace(DEADLINE_WORD, '');
    } else {
      before = before.replace(LEAD_IN_WORD, '');
    }
    text = `${before} ${after}`;
  }

  const title = text.replace(/\s+/g, ' ').replace(/^[\s,;:-]+|[\s,;:-]+$/g, '') || input.trim();
  const kind = forced ?? (when && hasTime && !isDeadline ? 'event' : 'task');

  if (kind === 'event') {
    // A forced event with no time lands on the next full hour.
    const start = when && hasTime ? when : (when ?? ref).set({ hour: when ? 9 : ref.hour + 1, minute: 0, second: 0, millisecond: 0 });
    const end = whenEnd && whenEnd > start ? whenEnd : start.plus({ minutes: estimateMin ?? 60 });
    return {
      kind,
      title,
      priority,
      estimateMin: Math.round(end.diff(start, 'minutes').minutes),
      dueAt: null,
      startAt: start.toUTC().toISO(),
      endAt: end.toUTC().toISO(),
      ...tagged,
      followUpAt: null,
    };
  }

  if (waitingOn) {
    // For a waiting task the date says when to chase it, not when it's due.
    const followUp = when
      ? hasTime
        ? when
        : when.set({ hour: 9, minute: 0, second: 0, millisecond: 0 })
      : ref.plus({ days: DEFAULT_FOLLOW_UP_DAYS }).set({ hour: 9, minute: 0, second: 0, millisecond: 0 });
    return {
      kind,
      title,
      priority,
      estimateMin,
      dueAt: null,
      startAt: null,
      endAt: null,
      ...tagged,
      followUpAt: followUp.toUTC().toISO(),
    };
  }

  let due = when ? (hasTime ? when : when.endOf('day').startOf('minute')) : null;
  // A repeating task with no date is first due on its next day (today if today is one).
  if (repeat && !due) {
    const dayEnd = ref.endOf('day').startOf('minute');
    due = nextOccurrence(repeat.rule, dayEnd.minus({ days: 1 }));
  }
  return {
    kind,
    title,
    priority,
    estimateMin,
    dueAt: due ? due.toUTC().toISO() : null,
    startAt: null,
    endAt: null,
    ...tagged,
    followUpAt: null,
    ...(repeat ? { recurrence: repeat.rule } : {}),
    ...(showFrom ? { showFrom } : {}),
  };
}
