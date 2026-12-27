// XP, levels and weekly quests. None of this touches money: it rewards doing the things Nestly is about (chores, lessons,
// saving toward goals) with points, a level title, new avatars and a little celebration.
//
// XP is always worked out from what a kid has actually done, never stored, so it can't drift or be double-counted.
// What IS stored is the last level they were told about (so a level-up is announced once) and which quests they finished.

import { dateInZone, addDays, weekday } from './dates.js';
import { PREMIUM_AVATARS } from './util.js';

export const LEVELS = [
  { level: 1, name: 'Egg', emoji: '🥚', xp: 0 },
  { level: 2, name: 'Hatchling', emoji: '🐣', xp: 30 },
  { level: 3, name: 'Fledgling', emoji: '🐥', xp: 80 },
  { level: 4, name: 'Nester', emoji: '🪺', xp: 150 },
  { level: 5, name: 'Flyer', emoji: '🕊️', xp: 250 },
  { level: 6, name: 'Soarer', emoji: '🦅', xp: 400 },
  { level: 7, name: 'Wise Owl', emoji: '🦉', xp: 600 },
  { level: 8, name: 'Golden Eagle', emoji: '🏅', xp: 850 },
  { level: 9, name: 'Phoenix', emoji: '🔥', xp: 1150 },
  { level: 10, name: 'Legend', emoji: '👑', xp: 1500 },
];

/** What earns XP, shown to kids so it's never a mystery. */
export const XP_RULES = [
  { key: 'chore', emoji: '🧹', text: 'Finish a chore your parent approves', xp: 10 },
  { key: 'lesson', emoji: '💡', text: 'Pass a Money Smarts lesson (first time)', xp: 15 },
  { key: 'goal', emoji: '🎯', text: 'Start a savings goal', xp: 5 },
  { key: 'purchase', emoji: '🏆', text: 'Reach a goal and buy it', xp: 25 },
  { key: 'badge', emoji: '🎖️', text: 'Earn a badge', xp: 10 },
  { key: 'quest', emoji: '⚡', text: 'Finish a weekly quest', xp: 30 },
];
const XP = Object.fromEntries(XP_RULES.map((r) => [r.key, r.xp]));

/** A quest is "do `stat` at least `target` times this week". */
export const QUESTS = [
  { key: 'lessons_2', emoji: '💡', title: 'Learn two lessons', text: 'Pass 2 different lessons this week', target: 2, stat: 'lessonsPassed' },
  { key: 'learn_days_3', emoji: '🔥', title: 'Learning streak', text: 'Pass a lesson on 3 different days', target: 3, stat: 'learnDays' },
  { key: 'perfect_quiz', emoji: '🌟', title: 'Perfect score', text: 'Get every question right in a quiz', target: 1, stat: 'perfects' },
  { key: 'chores_2', emoji: '🧹', title: 'Helping hands', text: 'Get 2 chores approved', target: 2, stat: 'choresApproved', needsChores: true },
  { key: 'save_goal', emoji: '🐷', title: 'Save up', text: 'Put at least $1 toward a goal', target: 1, stat: 'goalSaves' },
  { key: 'new_goal', emoji: '🎯', title: 'Dream big', text: 'Start a new savings goal', target: 1, stat: 'goalsStarted' },
];
const QUESTS_PER_WEEK = 3;
export const QUEST_MIN_SAVE_CENTS = 100;
const BY_KEY = new Map(QUESTS.map((q) => [q.key, q]));

/** The Monday of the week a YYYY-MM-DD date falls in. */
export const weekStartOf = (day) => addDays(day, -((weekday(day) + 6) % 7));

/** The level a given amount of XP is worth, with progress toward the next one. */
export function levelFor(xp) {
  let cur = LEVELS[0];
  for (const l of LEVELS) if (xp >= l.xp) cur = l;
  const next = LEVELS[cur.level] ?? null; // levels are numbered from 1, so index = the next level's number - 1
  return {
    level: cur.level,
    name: cur.name,
    emoji: cur.emoji,
    xp,
    intoLevel: xp - cur.xp,
    span: next ? next.xp - cur.xp : 0,
    next: next ? { level: next.level, name: next.name, emoji: next.emoji, xp: next.xp, xpToGo: next.xp - xp } : null,
  };
}

/** A tiny seeded shuffle so the same kid gets the same quests for a given week. */
function seededOrder(items, seedText) {
  let h = 2166136261;
  for (const ch of seedText) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const rand = () => ((h = (Math.imul(h, 1664525) + 1013904223) >>> 0) / 4294967296);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function createProgress(core) {
  const { q, atomic, notify, getUser, parentZone, clock, nowIso } = core;

  async function xpOf(kidId) {
    const r = await q(
      `SELECT
         (SELECT COUNT(*) FROM chore_claims WHERE kid_id = ? AND status = 'approved') AS chores,
         (SELECT COUNT(DISTINCT lesson_key) FROM lesson_attempts WHERE kid_id = ? AND passed = 1) AS lessons,
         (SELECT COUNT(*) FROM goals WHERE kid_id = ? AND status IN ('active', 'purchased')) AS goals,
         (SELECT COUNT(*) FROM goals WHERE kid_id = ? AND status = 'purchased') AS bought,
         (SELECT COUNT(*) FROM badges WHERE kid_id = ?) AS badges,
         (SELECT COUNT(*) FROM quest_done WHERE kid_id = ?) AS quests`,
    ).get(kidId, kidId, kidId, kidId, kidId, kidId);
    return r.chores * XP.chore + r.lessons * XP.lesson + r.goals * XP.goal + r.bought * XP.purchase + r.badges * XP.badge + r.quests * XP.quest;
  }

  /** What the kid has done in the week starting `weekStart` (Monday), in the family's time zone. */
  async function weekStats(kidId, zone, weekStart) {
    const end = addDays(weekStart, 6);
    const since = `${addDays(weekStart, -1)}T00:00:00.000Z`; // a day early covers every time zone; exact days are checked below
    const inWeek = (iso) => {
      const d = dateInZone(new Date(iso), zone);
      return d >= weekStart && d <= end;
    };
    const [attempts, claims, saves, goals] = await Promise.all([
      q('SELECT lesson_key, correct, total, passed, day FROM lesson_attempts WHERE kid_id = ? AND day >= ? AND day <= ?').all(kidId, weekStart, end),
      q("SELECT decided_at FROM chore_claims WHERE kid_id = ? AND status = 'approved' AND decided_at >= ?").all(kidId, since),
      q("SELECT created_at, amount_cents FROM transactions WHERE user_id = ? AND kind IN ('goal_save', 'goal_release') AND created_at >= ?").all(kidId, since),
      q("SELECT created_at FROM goals WHERE kid_id = ? AND status != 'cancelled' AND created_at >= ?").all(kidId, since),
    ]);
    const passed = attempts.filter((a) => a.passed);
    return {
      lessonsPassed: new Set(passed.map((a) => a.lesson_key)).size,
      learnDays: new Set(passed.map((a) => a.day)).size,
      perfects: new Set(attempts.filter((a) => a.correct === a.total).map((a) => a.lesson_key)).size,
      choresApproved: claims.filter((c) => inWeek(c.decided_at)).length,
      // Net money put into goals this week (saves minus anything taken back out). A cent saved and withdrawn doesn't count.
      goalSaves: -saves.filter((s) => inWeek(s.created_at)).reduce((sum, s) => sum + s.amount_cents, 0) >= QUEST_MIN_SAVE_CENTS ? 1 : 0,
      goalsStarted: goals.filter((g) => inWeek(g.created_at)).length,
    };
  }

  /**
   * This week's three quests. They are fixed the first time the KID's own screens ask (`pin`), so a parent opening a recap or an
   * export before chores exist can't decide a kid's week for them; until then the same picks are simply worked out again.
   */
  async function questKeysFor(kidId, week, { pin = false } = {}) {
    const row = await q('SELECT quests FROM quest_weeks WHERE kid_id = ? AND week = ?').get(kidId, week);
    if (row) return JSON.parse(row.quests).filter((k) => BY_KEY.has(k));
    const hasChores = !!(await q("SELECT 1 AS x FROM chores WHERE kid_id = ? AND status = 'active' LIMIT 1").get(kidId));
    const pool = QUESTS.filter((x) => hasChores || !x.needsChores);
    const keys = seededOrder(pool, `${kidId}:${week}`).slice(0, QUESTS_PER_WEEK).map((x) => x.key);
    if (!pin) return keys;
    await q('INSERT OR IGNORE INTO quest_weeks (kid_id, week, quests) VALUES (?, ?, ?)').run(kidId, week, JSON.stringify(keys));
    return JSON.parse((await q('SELECT quests FROM quest_weeks WHERE kid_id = ? AND week = ?').get(kidId, week)).quests);
  }

  /** Everything a screen needs: XP and level, this week's quests with progress. Read-only unless `pin` fixes the week's quests. */
  async function snapshot(kidId, { pin = false } = {}) {
    const kid = await getUser(kidId);
    const zone = await parentZone(kid);
    const today = dateInZone(clock(), zone);
    const week = weekStartOf(today);
    const keys = await questKeysFor(kidId, week, { pin });
    const [stats, doneRows, xp] = await Promise.all([weekStats(kidId, zone, week), q('SELECT quest_key FROM quest_done WHERE kid_id = ? AND week = ?').all(kidId, week), xpOf(kidId)]);
    const recorded = new Set(doneRows.map((r) => r.quest_key));
    const quests = keys.map((key) => {
      const def = BY_KEY.get(key);
      const count = Math.min(def.target, stats[def.stat]);
      return { key, emoji: def.emoji, title: def.title, text: def.text, target: def.target, count, done: count >= def.target, recorded: recorded.has(key) };
    });
    return { ...levelFor(xp), week, weekEnds: addDays(week, 6), quests, questsDone: quests.filter((x) => x.done).length };
  }

  async function levelOf(kidId) {
    return levelFor(await xpOf(kidId)).level;
  }

  /**
   * Records finished quests and announces level-ups. Cheap when nothing changed (reads only), so it is safe to call on
   * every screen load as well as after each action that can earn something.
   */
  async function evaluate(kidId) {
    const snap = await snapshot(kidId, { pin: true });
    const stored = await q('SELECT level FROM kid_levels WHERE kid_id = ?').get(kidId);
    const newlyDone = snap.quests.filter((x) => x.done && !x.recorded);
    if (!newlyDone.length && stored && snap.level <= stored.level) return { snapshot: snap, newQuests: [], levelUp: null };

    return atomic(async () => {
      const finished = [];
      for (const quest of newlyDone) {
        const info = await q('INSERT OR IGNORE INTO quest_done (kid_id, week, quest_key, done_at) VALUES (?, ?, ?, ?)').run(kidId, snap.week, quest.key, nowIso());
        if (info.changes) {
          finished.push(quest);
          await notify(kidId, { icon: quest.emoji, title: `Quest complete: ${quest.title}!`, body: `+${XP.quest} XP`, link: '#/' });
        }
      }
      const fresh = await snapshot(kidId, { pin: true }); // XP changed if a quest was finished
      const row = await q('SELECT level FROM kid_levels WHERE kid_id = ?').get(kidId);
      let levelUp = null;
      if (!row) {
        await q('INSERT OR IGNORE INTO kid_levels (kid_id, level, updated_at) VALUES (?, ?, ?)').run(kidId, fresh.level, nowIso()); // first time: no fanfare for what they had already
      } else if (fresh.level > row.level) {
        await q('UPDATE kid_levels SET level = ?, updated_at = ? WHERE kid_id = ? AND level < ?').run(fresh.level, nowIso(), kidId, fresh.level);
        levelUp = { level: fresh.level, name: fresh.name, emoji: fresh.emoji };
        const unlocked = PREMIUM_AVATARS.filter(([, need]) => need > row.level && need <= fresh.level).map(([a]) => a);
        await notify(kidId, {
          icon: fresh.emoji,
          title: `Level up! You're a ${fresh.name}`,
          body: unlocked.length ? `New avatars unlocked: ${unlocked.join(' ')}` : `Level ${fresh.level} reached`,
          link: '#/',
        });
      }
      return { snapshot: fresh, newQuests: finished.map((x) => ({ key: x.key, emoji: x.emoji, title: x.title })), levelUp };
    });
  }

  return { snapshot, evaluate, levelOf };
}

