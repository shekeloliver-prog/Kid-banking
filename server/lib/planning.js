// Looking ahead: savings goals with a date, a parent adding to a goal, a "coming up" calendar, and kids offering to do jobs.
// Nothing here creates money. A chip-in moves a parent's own balance, and an accepted offer just becomes an ordinary chore.

import { HttpError, money } from './util.js';
import { dateInZone, addDays, advance, parseYmd } from './dates.js';
import { CHORE_EMOJI, MIN_REWARD_CENTS, MAX_REWARD_CENTS } from './chores.js';

export const MAX_PENDING_OFFERS = 3;
export const MAX_GOAL_YEARS = 5;
export const UPCOMING_MAX_DAYS = 60;
const UPCOMING_MAX_EVENTS = 200;

const dayNumber = (s) => {
  const { y, m, d } = parseYmd(s);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
};
export const daysBetween = (from, to) => dayNumber(to) - dayNumber(from);

/**
 * What a goal with a date needs: the money still missing and what that is per week from now. Null when there's nothing to
 * plan (no date, or the goal is finished). `late` means the date has passed and the goal isn't funded.
 */
export function goalPlan(goal, today) {
  if (goal.status !== 'active' || !goal.target_date) return null;
  const needCents = Math.max(0, goal.target_cents - goal.saved_cents);
  const daysLeft = daysBetween(today, goal.target_date);
  if (needCents === 0) return { daysLeft, needCents, perWeekCents: 0, late: false, funded: true };
  const weeks = Math.max(1, Math.ceil(Math.max(daysLeft, 0) / 7));
  return { daysLeft, needCents, perWeekCents: Math.ceil(needCents / weeks), late: daysLeft < 0, funded: false };
}

export function createPlanning(core) {
  const { q, atomic, getUser, ownKid, notify, tellOtherParents, actorName, transfer, nowIso, clock, notFound } = core;

  const familyToday = async (kid) => dateInZone(clock(), await core.parentZone(kid));

  // ───────────── goal dates ─────────────

  /** A date for a goal: today or later, and not absurdly far away. Null clears it. */
  async function checkGoalDate(kid, date, existing = null) {
    if (date == null) return null;
    const today = await familyToday(kid);
    if (date === existing) return date;
    if (date < today) throw new HttpError(400, 'invalid', 'Pick today or a day coming up.');
    if (date > addDays(today, 365 * MAX_GOAL_YEARS)) throw new HttpError(400, 'invalid', `Pick a date within ${MAX_GOAL_YEARS} years.`);
    return date;
  }

  async function setGoalDate(kidId, goalId, date) {
    return atomic(async () => {
      const kid = await getUser(kidId);
      const goal = await q('SELECT * FROM goals WHERE id = ? AND kid_id = ?').get(goalId, kidId);
      if (!goal) throw notFound('That goal');
      if (goal.status !== 'active') throw new HttpError(400, 'goal_closed', 'That goal is already finished.');
      const next = await checkGoalDate(kid, date, goal.target_date);
      await q('UPDATE goals SET target_date = ? WHERE id = ?').run(next, goalId);
      return { targetDate: next };
    });
  }

  // ───────────── a parent adds to a goal ─────────────

  /**
   * The parent's own money goes to the kid and straight into the goal, in one step. Not matching, not a bonus: the amount that
   * leaves the parent's balance is exactly what arrives, and it can't go past what the goal still needs.
   */
  async function chipIn(parentId, kidId, goalId, amount, note = null) {
    return atomic(async () => {
      const kid = await ownKid(parentId, kidId);
      const parent = await getUser(parentId);
      const goal = await q('SELECT * FROM goals WHERE id = ? AND kid_id = ?').get(goalId, kidId);
      if (!goal) throw notFound('That goal');
      if (goal.status !== 'active') throw new HttpError(400, 'goal_closed', 'That goal is already finished.');
      const room = goal.target_cents - goal.saved_cents;
      if (amount > room) throw new HttpError(400, 'over_target', room === 0 ? 'That goal is already fully funded!' : `It only needs ${money(room)} more.`);
      if (parent.balance_cents < amount) throw new HttpError(400, 'insufficient_funds', `You have ${money(parent.balance_cents)} available. Add funds to chip in ${money(amount)}.`);
      await transfer(parent, kid, amount, { fromKind: 'send', toKind: 'receive', note: note ? `Chip-in: ${goal.name} — ${note}` : `Chip-in: ${goal.name}` });
      const { reached } = await core.saveToGoal(kidId, goalId, amount);
      await notify(kidId, {
        icon: goal.emoji,
        title: `${actorName(parent)} put ${money(amount)} toward ${goal.name}!`,
        body: note ?? (reached ? 'You did it. Time to buy it!' : 'Keep going!'),
        link: '#/goals',
      });
      await tellOtherParents(parentId, { icon: goal.emoji, title: `${actorName(parent)} chipped in ${money(amount)} for ${kid.name}’s ${goal.name}`, link: '#/activity' });
      await core.logFamily(parentId, { icon: goal.emoji, kidId, text: `Chipped in ${money(amount)} for ${kid.name}’s “${goal.name}”` });
      return { balanceCents: (await getUser(parentId)).balance_cents, reached };
    });
  }

  // ───────────── coming up ─────────────

  async function eventsFor(kids, zone, days) {
    const today = dateInZone(clock(), zone);
    const until = addDays(today, days);
    const events = [];
    for (const kid of kids) {
      const who = { kidId: kid.id, kidName: kid.name, avatar: kid.avatar, color: kid.color };
      const c = await core.controlsRow(kid.id);
      if (c?.allowance_active && c.allowance_next) {
        let d = c.allowance_next;
        for (let i = 0; d <= until && i < 60; i++) {
          if (d >= today) events.push({ ...who, date: d, kind: 'allowance', emoji: '🗓️', title: 'Allowance day', amountCents: c.allowance_cents });
          d = advance(d, c.allowance_freq, c.allowance_day);
        }
      }
      for (const ch of await q("SELECT id, title, emoji, reward_cents, due_date FROM chores WHERE kid_id = ? AND status = 'active' AND due_date IS NOT NULL AND due_date <= ? ORDER BY due_date").all(kid.id, until)) {
        const done = await q("SELECT 1 AS x FROM chore_claims WHERE chore_id = ? AND status IN ('pending', 'approved') LIMIT 1").get(ch.id);
        if (done) continue;
        events.push({ ...who, date: ch.due_date, kind: 'chore', emoji: ch.emoji, title: ch.title, amountCents: ch.reward_cents, overdue: ch.due_date < today, choreId: ch.id });
      }
      for (const g of await q("SELECT * FROM goals WHERE kid_id = ? AND status = 'active' AND target_date IS NOT NULL AND target_date <= ? ORDER BY target_date").all(kid.id, until)) {
        const plan = goalPlan(g, today);
        if (plan.funded) continue;
        events.push({ ...who, date: g.target_date, kind: 'goal', emoji: g.emoji, title: g.name, amountCents: plan.needCents, overdue: plan.late, goalId: g.id });
      }
    }
    const order = { chore: 0, goal: 1, allowance: 2 };
    events.sort((a, b) => a.date.localeCompare(b.date) || order[a.kind] - order[b.kind] || a.kidName.localeCompare(b.kidName));
    return { today, until, days, events: events.slice(0, UPCOMING_MAX_EVENTS) };
  }

  async function upcomingForParent(parentId, days = 30) {
    const parent = await getUser(parentId);
    const kids = await q("SELECT id, name, avatar, color FROM users WHERE parent_id = ? AND role = 'kid' ORDER BY id").all(parentId);
    return eventsFor(kids, parent.timezone, days);
  }

  async function upcomingForKid(kidId, days = 30) {
    const kid = await getUser(kidId);
    return eventsFor([kid], await core.parentZone(kid), days);
  }

  // ───────────── job offers ─────────────

  const offerDto = (o) => ({
    id: o.id,
    kidId: o.kid_id,
    ...(o.kid_name ? { kidName: o.kid_name, avatar: o.kid_avatar, color: o.kid_color } : {}),
    title: o.title,
    emoji: o.emoji,
    rewardCents: o.reward_cents,
    note: o.note,
    status: o.status,
    responseNote: o.response_note,
    createdAt: o.created_at,
    decidedAt: o.decided_at,
  });

  async function createOffer(kidId, { title, emoji, rewardCents, note = null }) {
    return atomic(async () => {
      const kid = await getUser(kidId);
      if (!CHORE_EMOJI.includes(emoji)) throw new HttpError(400, 'invalid', 'Pick one of the icons.');
      if (!Number.isInteger(rewardCents) || rewardCents < MIN_REWARD_CENTS || rewardCents > MAX_REWARD_CENTS) {
        throw new HttpError(400, 'invalid', `Ask for between ${money(MIN_REWARD_CENTS)} and ${money(MAX_REWARD_CENTS)}.`);
      }
      const pending = (await q("SELECT COUNT(*) AS n FROM chore_offers WHERE kid_id = ? AND status = 'pending'").get(kidId)).n;
      if (pending >= MAX_PENDING_OFFERS) throw new HttpError(400, 'limit', 'You already have a few offers waiting. Hang tight!');
      const info = await q('INSERT INTO chore_offers (kid_id, title, emoji, reward_cents, note, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(kidId, title, emoji, rewardCents, note, nowIso());
      await notify(kid.parent_id, { icon: emoji, mail: true, family: true, title: `${kid.name} offered to “${title}” for ${money(rewardCents)}`, body: note, link: '#/requests' });
      return Number(info.lastInsertRowid);
    });
  }

  async function cancelOffer(kidId, offerId) {
    const done = await q("UPDATE chore_offers SET status = 'cancelled', decided_at = ? WHERE id = ? AND kid_id = ? AND status = 'pending'").run(nowIso(), offerId, kidId);
    if (!done.changes) throw notFound('That offer');
  }

  const OFFER_SELECT = `SELECT o.*, k.name AS kid_name, k.avatar AS kid_avatar, k.color AS kid_color FROM chore_offers o JOIN users k ON k.id = o.kid_id`;

  async function offersForKid(kidId, limit = 10) {
    return (await q(`${OFFER_SELECT} WHERE o.kid_id = ? ORDER BY (o.status = 'pending') DESC, o.id DESC LIMIT ?`).all(kidId, limit)).map(offerDto);
  }

  async function offersForParent(parentId) {
    const pending = await q(`${OFFER_SELECT} WHERE k.parent_id = ? AND o.status = 'pending' ORDER BY o.id`).all(parentId);
    const recent = await q(`${OFFER_SELECT} WHERE k.parent_id = ? AND o.status IN ('accepted', 'declined') ORDER BY o.decided_at DESC, o.id DESC LIMIT 10`).all(parentId);
    return { pending: pending.map(offerDto), recent: recent.map(offerDto) };
  }

  const pendingOfferCount = async (parentId) =>
    (await q("SELECT COUNT(*) AS n FROM chore_offers o JOIN users k ON k.id = o.kid_id WHERE k.parent_id = ? AND o.status = 'pending'").get(parentId)).n;

  /** Accepting makes an ordinary one-time chore for that kid (optionally at a different price or with a due date). */
  async function decideOffer(parentId, offerId, accept, { rewardCents = null, dueDate = null, note = null } = {}) {
    return atomic(async () => {
      const offer = await q(`${OFFER_SELECT} WHERE o.id = ? AND k.parent_id = ?`).get(offerId, parentId);
      if (!offer) throw notFound('That offer');
      if (offer.status !== 'pending') throw new HttpError(409, 'already_decided', 'That offer was already answered.');
      const parent = await getUser(parentId);
      let choreId = null;
      let price = offer.reward_cents;
      if (accept) {
        price = rewardCents ?? offer.reward_cents;
        if (!Number.isInteger(price) || price < MIN_REWARD_CENTS || price > MAX_REWARD_CENTS) {
          throw new HttpError(400, 'invalid', `Pick between ${money(MIN_REWARD_CENTS)} and ${money(MAX_REWARD_CENTS)}.`);
        }
        choreId = Number(await core.chores.createChore(parentId, offer.kid_id, { title: offer.title, emoji: offer.emoji, rewardCents: price, repeat: 'once', dueDate }));
      }
      await q('UPDATE chore_offers SET status = ?, response_note = ?, chore_id = ?, decided_at = ? WHERE id = ?').run(accept ? 'accepted' : 'declined', note, choreId, nowIso(), offerId);
      if (!accept) {
        await notify(offer.kid_id, { icon: '🙅', title: `${actorName(parent)} said not this time to “${offer.title}”`, body: note, link: '#/chores' });
      }
      await tellOtherParents(parentId, { icon: offer.emoji, title: `${actorName(parent)} ${accept ? 'accepted' : 'declined'} ${offer.kid_name}’s offer to “${offer.title}”`, link: '#/requests' });
      await core.logFamily(parentId, { icon: offer.emoji, kidId: offer.kid_id, text: `${accept ? 'Accepted' : 'Declined'} ${offer.kid_name}’s offer to “${offer.title}”${accept ? ` for ${money(price)}` : ''}` });
      return { choreId };
    });
  }

  // ───────────── asking for help with a goal ─────────────

  /** "Can you help with this?": tells the parents once a day per goal. It asks for nothing in particular and moves no money. */
  async function askForHelp(kidId, goalId) {
    return atomic(async () => {
      const kid = await getUser(kidId);
      const goal = await q('SELECT * FROM goals WHERE id = ? AND kid_id = ?').get(goalId, kidId);
      if (!goal) throw notFound('That goal');
      if (goal.status !== 'active') throw new HttpError(400, 'goal_closed', 'That goal is already finished.');
      const need = goal.target_cents - goal.saved_cents;
      if (need <= 0) throw new HttpError(400, 'over_target', 'That goal is already fully funded!');
      const since = new Date(clock().getTime() - 24 * 60 * 60 * 1000).toISOString();
      if (goal.help_asked_at && goal.help_asked_at > since) throw new HttpError(429, 'already_asked', 'You already asked today. Give them a little time!');
      await q('UPDATE goals SET help_asked_at = ? WHERE id = ?').run(nowIso(), goalId);
      await notify(kid.parent_id, {
        icon: goal.emoji,
        mail: true,
        family: true,
        title: `${kid.name} would love help with “${goal.name}”`,
        body: `${money(goal.saved_cents)} saved so far, ${money(need)} to go. You can chip in from their page.`,
        link: `#/kids/${kidId}`,
      });
      return { askedAt: (await q('SELECT help_asked_at FROM goals WHERE id = ?').get(goalId)).help_asked_at };
    });
  }

  return { askForHelp, checkGoalDate, setGoalDate, chipIn, upcomingForParent, upcomingForKid, createOffer, cancelOffer, offersForKid, offersForParent, pendingOfferCount, decideOffer };
}
