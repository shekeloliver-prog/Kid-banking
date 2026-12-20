// Weekly recaps: what each kid did in a calendar week (Monday to Sunday, in the family's time zone), next to the week
// before, plus a few plain-English highlights. Everything is worked out from what's already recorded; nothing is stored.

import { dateInZone, addDays } from './dates.js';
import { weekStartOf } from './progress.js';
import { money } from './util.js';

export const MAX_WEEKS_BACK = 8;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A few readable lines about one kid's week. `you` writes them to the kid instead of about them. */
export function highlightsFor(name, w, { you = false } = {}) {
  const who = you ? 'You' : name;
  const own = you ? 'your' : 'their';
  const lines = [];
  if (w.choresDone) lines.push(`${who} finished ${plural(w.choresDone, 'chore')} and earned ${money(w.choreCents)}.`);
  if (w.savedCents > 0) lines.push(`${who} put ${money(w.savedCents)} toward ${own} goals.`);
  for (const g of w.goalsReached) lines.push(`${who} reached a goal: ${g.emoji} ${g.name}!`);
  if (w.lessonsPassed) lines.push(`${who} passed ${plural(w.lessonsPassed, 'Money Smarts lesson')}.`);
  if (w.questsDone) lines.push(`${who} finished ${plural(w.questsDone, 'weekly quest')}.`);
  if (w.badgesEarned) lines.push(`${who} earned ${plural(w.badgesEarned, 'new badge')}.`);
  return lines;
}

export function createRecap(core) {
  const { q, getUser, parentZone, clock } = core;

  function weekWindow(zone, weeksAgo) {
    const today = dateInZone(clock(), zone);
    const start = addDays(weekStartOf(today), -7 * weeksAgo);
    return { today, start, end: addDays(start, 6) };
  }

  async function kidWeek(kid, zone, start, end) {
    const since = `${addDays(start, -1)}T00:00:00.000Z`; // a day early covers every time zone; exact days are checked below
    const until = `${addDays(end, 2)}T00:00:00.000Z`;
    const inWeek = (iso) => {
      const d = dateInZone(new Date(iso), zone);
      return d >= start && d <= end;
    };
    const [txs, attempts, quests, badges, bought] = await Promise.all([
      q('SELECT kind, amount_cents, created_at FROM transactions WHERE user_id = ? AND created_at >= ? AND created_at < ?').all(kid.id, since, until),
      q('SELECT lesson_key FROM lesson_attempts WHERE kid_id = ? AND passed = 1 AND day >= ? AND day <= ?').all(kid.id, start, end),
      q('SELECT COUNT(*) AS n FROM quest_done WHERE kid_id = ? AND week = ?').get(kid.id, start),
      q('SELECT earned_at FROM badges WHERE kid_id = ? AND earned_at >= ? AND earned_at < ?').all(kid.id, since, until),
      q("SELECT name, emoji, closed_at FROM goals WHERE kid_id = ? AND status = 'purchased' AND closed_at >= ? AND closed_at < ?").all(kid.id, since, until),
    ]);
    const mine = txs.filter((t) => inWeek(t.created_at));
    const total = (kinds) => mine.filter((t) => kinds.includes(t.kind)).reduce((s, t) => s + t.amount_cents, 0);
    return {
      choresDone: mine.filter((t) => t.kind === 'chore_in').length,
      choreCents: total(['chore_in']),
      allowanceCents: total(['allowance_in']),
      giftCents: total(['receive']),
      spentCents: -total(['spend']),
      savedCents: Math.max(0, -total(['goal_save', 'goal_release'])), // money put into goals, less what was taken back out
      lessonsPassed: new Set(attempts.map((a) => a.lesson_key)).size,
      questsDone: quests.n,
      badgesEarned: badges.filter((b) => inWeek(b.earned_at)).length,
      goalsReached: bought.filter((g) => inWeek(g.closed_at)).map((g) => ({ name: g.name, emoji: g.emoji })),
    };
  }

  const sumOver = (kids, key) => kids.reduce((s, k) => s + (Array.isArray(k.week[key]) ? k.week[key].length : k.week[key]), 0);

  /** The parent's view: every kid, this week against the one before, and the family's totals. */
  async function familyRecap(parentId, weeksAgo = 0) {
    const parent = await getUser(parentId);
    const zone = parent.timezone;
    const now = weekWindow(zone, weeksAgo);
    const before = weekWindow(zone, weeksAgo + 1);
    const rows = await q("SELECT * FROM users WHERE parent_id = ? AND role = 'kid' ORDER BY id").all(parentId);
    const kids = [];
    for (const kid of rows) {
      const [week, prev, snap] = await Promise.all([kidWeek(kid, zone, now.start, now.end), kidWeek(kid, zone, before.start, before.end), core.progress.snapshot(kid.id)]);
      kids.push({ id: kid.id, name: kid.name, avatar: kid.avatar, color: kid.color, level: { level: snap.level, name: snap.name, emoji: snap.emoji }, week, before: prev });
    }
    const highlights = kids.flatMap((k) => highlightsFor(k.name, k.week)).slice(0, 10);
    return {
      weekStart: now.start,
      weekEnd: now.end,
      weeksAgo,
      isCurrent: weeksAgo === 0,
      kids,
      totals: {
        choresDone: sumOver(kids, 'choresDone'),
        earnedCents: kids.reduce((s, k) => s + k.week.choreCents + k.week.allowanceCents + k.week.giftCents, 0),
        spentCents: sumOver(kids, 'spentCents'),
        savedCents: sumOver(kids, 'savedCents'),
        lessonsPassed: sumOver(kids, 'lessonsPassed'),
        goalsReached: sumOver(kids, 'goalsReached'),
      },
      highlights,
    };
  }

  /** A kid's own week, in their own words. */
  async function kidRecap(kidId) {
    const kid = await getUser(kidId);
    const zone = await parentZone(kid);
    const now = weekWindow(zone, 0);
    const before = weekWindow(zone, 1);
    const [week, prev] = await Promise.all([kidWeek(kid, zone, now.start, now.end), kidWeek(kid, zone, before.start, before.end)]);
    return { weekStart: now.start, weekEnd: now.end, week, before: prev, highlights: highlightsFor(kid.name, week, { you: true }) };
  }

  return { familyRecap, kidRecap };
}
