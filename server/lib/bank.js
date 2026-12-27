// The banking engine. Any operation that moves money runs inside a single database
// transaction, so a failure part-way through can never leave the books out of balance.
//
// Ledger conventions (transactions table):
//   amount_cents  signed effect on the owner's money, in cents
//   kind          what happened (see KINDS below)
//   counterparty  who is on the other side; for goal rows it holds the goal's name
//
// Kinds that only exist on the kid's side of the ledger (never mirrored to a parent row):
//   spend, goal_save, goal_release, goal_purchase
// A goal_purchase does not touch the spendable balance: that money already left it
// when it was saved to the goal.

import { HttpError, cents, oneOf, FREQUENCIES, CATEGORIES, money, MAX_CENTS } from './util.js';
import { dateInZone, firstDue, advance, addDays } from './dates.js';
import { createBadges } from './badges.js';
import { createChores } from './chores.js';
import { createInsights } from './insights.js';
import { createLessons } from './lessons.js';
import { createFamily } from './family.js';
import { createData } from './data.js';
import { createPayments } from './payments.js';
import { createProgress } from './progress.js';
import { createSecurity } from './security.js';
import { createRecap } from './recap.js';
import { createCoParents } from './coparents.js';
import { createMail } from './email.js';
import { createPlanning, goalPlan } from './planning.js';
import { createApprovals } from './approvals.js';
import { createFamilyLog } from './famlog.js';
import { AsyncLocalStorage } from 'node:async_hooks';

export const KID_ONLY_KINDS = ['spend', 'goal_save', 'goal_release', 'goal_purchase'];
export const MAX_DEPOSIT_CENTS = 50_000; // $500 of practice money at a time
const MAX_KIDS = 12;
const MAX_ACTIVE_GOALS = 10;
const MAX_PENDING_REQUESTS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const CATEGORY_EMOJI = { food: '🍕', games: '🎮', toys: '🧸', books: '📚', fun: '🎬', gifts: '🎁', giving: '💝', other: '✨' };
export const AUTOSAVE_STEPS = [0, 10, 20, 30, 40, 50];

const notFound = (what = 'That') => new HttpError(404, 'not_found', `${what} wasn't found.`);

/** `payments` is the card provider (see payments.js) or null when card payments aren't set up. */
export function createBank(db, clock = () => new Date(), { payments = null, dataKey = null, mail = null } = {}) {
  const q = (sql) => ({
    get: (...args) => db.get(sql, args),
    all: (...args) => db.all(sql, args),
    run: (...args) => db.run(sql, args),
  });
  const nowIso = () => clock().toISOString();
  const atomic = (fn) => db.atomic(fn);

  // The parent behind the current request, so a money move can say who did it and tell the other parents.
  const actorStore = new AsyncLocalStorage();
  const actor = () => actorStore.getStore() ?? null;
  /** Runs fn as this parent: `{ id, name, coParent }`. */
  const runAs = (who, fn) => actorStore.run(who, fn);
  const actorName = (parent) => actor()?.name ?? parent.name;

  // ───────────────────────── low-level ledger ─────────────────────────

  async function post(userId, { kind, amount, delta = amount, counterparty = null, note = null, category = null, goalId = null }) {
    const u = await q('SELECT balance_cents FROM users WHERE id = ?').get(userId);
    if (!u) throw notFound('Account');
    if (u.balance_cents + delta < 0) throw new HttpError(400, 'insufficient_funds', 'Not enough money for that.');
    if (delta !== 0) await q('UPDATE users SET balance_cents = balance_cents + ? WHERE id = ?').run(delta, userId);
    const by = actor()?.coParent ? actor().id : null; // only a co-parent's actions carry a "by"
    const info = await q(
      `INSERT INTO transactions (user_id, kind, amount_cents, counterparty_id, counterparty_name, note, category, goal_id, actor_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(userId, kind, amount, counterparty?.id ?? null, counterparty?.name ?? null, note, category, goalId, by, nowIso());
    return Number(info.lastInsertRowid);
  }

  async function transfer(from, to, amount, { fromKind, toKind, note = null }) {
    await post(from.id, { kind: fromKind, amount: -amount, counterparty: to, note });
    // A kid sees which parent it was, even when that's a co-parent acting on the owner's account.
    await post(to.id, { kind: toKind, amount, counterparty: from.role === 'parent' ? { id: from.id, name: actorName(from) } : from, note });
  }

  /**
   * Tells someone. With `family: true` and a family's owner as the recipient, their co-parents hear it too (what the kids do is
   * the whole family's business). Anything else, like security notices and saved cards, stays with the one account it is about.
   */
  async function notify(userId, { icon = '🔔', title, body = null, link = null, mail = false, family = false }) {
    const recipients = family ? [userId, ...(await coParentIds(userId))] : [userId];
    for (const to of recipients) {
      await q('INSERT INTO notifications (user_id, icon, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(to, icon, title, body, link, nowIso());
      if (mail) await core.mail?.alert(to, { title, body });
    }
  }

  const coParentIds = async (ownerId) => (await q('SELECT id FROM users WHERE family_owner_id = ?').all(ownerId)).map((r) => r.id);

  /** Lets the OTHER parents in a family know what one of them just did. */
  async function tellOtherParents(familyId, { icon = '👪', title, body = null, link = null }) {
    const me = actor();
    if (!me) return;
    for (const id of [familyId, ...(await coParentIds(familyId))]) {
      if (id === me.id) continue;
      await q('INSERT INTO notifications (user_id, icon, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, icon, title, body, link, nowIso());
    }
  }

  // A user plus their FAMILY's plan and card count (a kid's plan is their parent's), so one row answers "may this person use the app yet?".
  const getUser = (id) =>
    q(
      `SELECT u.*, COALESCE(p.plan, u.plan) AS family_plan, COALESCE(u.parent_id, u.family_owner_id, u.id) AS family_id,
              (SELECT COUNT(*) FROM payment_methods m WHERE m.parent_id = COALESCE(u.parent_id, u.family_owner_id, u.id)) AS family_cards
       FROM users u LEFT JOIN users p ON p.id = COALESCE(u.parent_id, u.family_owner_id) WHERE u.id = ?`,
    ).get(id);

  async function ownKid(parentId, kidId) {
    const kid = await q("SELECT * FROM users WHERE id = ? AND role = 'kid' AND parent_id = ?").get(kidId, parentId);
    if (!kid) throw notFound('That kid');
    return kid;
  }

  // ───────────────────────── controls ─────────────────────────

  async function controlsRow(kidId) {
    return await q('SELECT * FROM kid_controls WHERE kid_id = ?').get(kidId);
  }

  function controlsDto(row) {
    return {
      frozen: !!row.frozen,
      weeklyLimitCents: row.weekly_limit_cents,
      maxRequestCents: row.max_request_cents,
      approvalOverCents: row.approval_over_cents ?? null,
      autosavePct: row.autosave_pct ?? 0,
      allowance: {
        cents: row.allowance_cents,
        freq: row.allowance_freq,
        day: row.allowance_day,
        active: !!row.allowance_active,
        next: row.allowance_active ? row.allowance_next : null,
      },
    };
  }

  async function parentZone(kid) {
    return (await q('SELECT timezone FROM users WHERE id = ?').get(kid.parent_id))?.timezone ?? 'UTC';
  }

  async function updateControls(parentId, kidId, input) {
    return atomic(async () => {
      const kid = await ownKid(parentId, kidId);
      const cur = await controlsRow(kidId);
      const next = { ...cur };
      const notes = [];

      if ('frozen' in input) {
        if (typeof input.frozen !== 'boolean') throw new HttpError(400, 'invalid', 'Frozen must be true or false.');
        if (input.frozen !== !!cur.frozen) {
          notes.push(
            input.frozen
              ? { icon: '⏸️', title: 'Spending is paused', body: 'Your parent paused spending. You can still save and ask for money.' }
              : { icon: '▶️', title: 'Spending is back on', body: 'Your parent turned spending back on.' },
          );
        }
        next.frozen = input.frozen ? 1 : 0;
      }
      if ('weeklyLimitCents' in input) {
        next.weekly_limit_cents =
          input.weeklyLimitCents === null
            ? null
            : cents(input.weeklyLimitCents, { field: 'Weekly limit', min: 100, max: MAX_CENTS });
      }
      if ('maxRequestCents' in input) {
        next.max_request_cents =
          input.maxRequestCents === null
            ? null
            : cents(input.maxRequestCents, { field: 'Request cap', min: 100, max: MAX_CENTS });
      }
      if ('approvalOverCents' in input) {
        next.approval_over_cents = input.approvalOverCents === null ? null : cents(input.approvalOverCents, { field: 'Ask-first amount', min: 100, max: MAX_CENTS });
        if (next.approval_over_cents !== (cur.approval_over_cents ?? null)) {
          notes.push(
            next.approval_over_cents == null
              ? { icon: '🛒', title: 'Bigger purchases no longer need a yes', body: 'You can spend your money without asking first.' }
              : { icon: '🛒', title: 'Bigger purchases need a yes', body: `Purchases of ${money(next.approval_over_cents)} or more need your parent’s OK first.` },
          );
        }
      }
      if ('autosavePct' in input) {
        if (!AUTOSAVE_STEPS.includes(input.autosavePct)) throw new HttpError(400, 'invalid', 'Pick 0, 10, 20, 30, 40 or 50 percent.');
        next.autosave_pct = input.autosavePct;
        if (next.autosave_pct !== (cur.autosave_pct ?? 0)) {
          notes.push(
            next.autosave_pct === 0
              ? { icon: '🐷', title: 'Save first is off', body: 'Your whole allowance now goes to your spending money.' }
              : { icon: '🐷', title: 'Save first is on', body: `${next.autosave_pct}% of each allowance goes straight into your first goal.` },
          );
        }
      }
      if ('allowance' in input) {
        const a = input.allowance ?? {};
        const freq = oneOf(a.freq, FREQUENCIES, { field: 'Frequency' });
        const day = a.day;
        const dayOk = freq === 'monthly' ? Number.isInteger(day) && day >= 1 && day <= 28 : Number.isInteger(day) && day >= 0 && day <= 6;
        if (!dayOk) throw new HttpError(400, 'invalid', 'Pick a valid day for the allowance.');
        if (typeof a.active !== 'boolean') throw new HttpError(400, 'invalid', 'Allowance on/off must be true or false.');
        const amount = cents(a.cents, { field: 'Allowance', min: 100, max: 100_000 });

        const scheduleChanged = freq !== cur.allowance_freq || day !== cur.allowance_day;
        next.allowance_cents = amount;
        next.allowance_freq = freq;
        next.allowance_day = day;
        next.allowance_active = a.active ? 1 : 0;
        if (!a.active) {
          next.allowance_next = null;
        } else if (!cur.allowance_active || scheduleChanged || !cur.allowance_next) {
          next.allowance_next = firstDue(dateInZone(clock(), await parentZone(kid)), freq, day);
        }
        next.allowance_fail_notified = null;
        if (a.active && (!cur.allowance_active || amount !== cur.allowance_cents || scheduleChanged)) {
          notes.push({
            icon: '🗓️',
            title: 'Your allowance is set',
            body: `${money(amount)} ${freq === 'weekly' ? 'every week' : freq === 'biweekly' ? 'every other week' : 'every month'}.`,
          });
        }
      }

      await q(
        `UPDATE kid_controls SET frozen = ?, weekly_limit_cents = ?, max_request_cents = ?, allowance_cents = ?,
           allowance_freq = ?, allowance_day = ?, allowance_active = ?, allowance_next = ?, allowance_fail_notified = ?,
           approval_over_cents = ?, autosave_pct = ?
         WHERE kid_id = ?`,
      ).run(
        next.frozen,
        next.weekly_limit_cents,
        next.max_request_cents,
        next.allowance_cents,
        next.allowance_freq,
        next.allowance_day,
        next.allowance_active,
        next.allowance_next,
        next.allowance_fail_notified,
        next.approval_over_cents ?? null,
        next.autosave_pct ?? 0,
        kidId,
      );
      for (const n of notes) await notify(kidId, { ...n, link: '#/' });
      // What changed, in words, for the family log.
      const changes = [];
      if (next.frozen !== cur.frozen) changes.push(next.frozen ? 'paused spending' : 'turned spending back on');
      if (next.weekly_limit_cents !== cur.weekly_limit_cents) changes.push(next.weekly_limit_cents == null ? 'removed the weekly limit' : `set the weekly limit to ${money(next.weekly_limit_cents)}`);
      if (next.max_request_cents !== cur.max_request_cents) changes.push(next.max_request_cents == null ? 'removed the request cap' : `set the request cap to ${money(next.max_request_cents)}`);
      if (next.allowance_active !== cur.allowance_active || (next.allowance_active && (next.allowance_cents !== cur.allowance_cents || next.allowance_freq !== cur.allowance_freq || next.allowance_day !== cur.allowance_day))) {
        changes.push(next.allowance_active ? `set the allowance to ${money(next.allowance_cents)} ${next.allowance_freq}` : 'turned the allowance off');
      }
      if ((next.approval_over_cents ?? null) !== (cur.approval_over_cents ?? null)) changes.push(next.approval_over_cents == null ? 'turned off ask-first purchases' : `made purchases of ${money(next.approval_over_cents)}+ ask first`);
      if ((next.autosave_pct ?? 0) !== (cur.autosave_pct ?? 0)) changes.push(next.autosave_pct ? `set save-first to ${next.autosave_pct}%` : 'turned off save-first');
      if (changes.length) await core.logFamily(parentId, { icon: '⚙️', kidId, text: `Changed ${kid.name}’s settings: ${changes.join('; ')}` });
      if (notes.length || 'weeklyLimitCents' in input || 'maxRequestCents' in input) {
        await tellOtherParents(parentId, { icon: '⚙️', title: `${actorName(await getUser(parentId))} changed ${kid.name}’s settings`, link: `#/kid/${kidId}` });
      }
      return controlsDto(await controlsRow(kidId));
    });
  }

  // ───────────────────────── spending window ─────────────────────────

  /** Spending in the last 7 days and when the oldest purchase rolls out of the window. */
  async function spendWindow(kidId) {
    const since = new Date(clock().getTime() - 7 * DAY_MS).toISOString();
    const row = await q(
      `SELECT COALESCE(-SUM(amount_cents), 0) AS spent, MIN(created_at) AS oldest
       FROM transactions WHERE user_id = ? AND kind = 'spend' AND created_at > ?`,
    ).get(kidId, since);
    return {
      spentCents: row.spent,
      freesUpAt: row.oldest ? new Date(new Date(row.oldest).getTime() + 7 * DAY_MS).toISOString() : null,
    };
  }

  // ───────────────────────── parent actions ─────────────────────────

  async function addFunds(parentId, amount) {
    cents(amount, { field: 'Amount', max: MAX_DEPOSIT_CENTS });
    return atomic(async () => {
      await post(parentId, { kind: 'deposit', amount, note: 'Practice funds' });
      return (await getUser(parentId)).balance_cents;
    });
  }

  async function sendMoney(parentId, kidId, amount, note) {
    return atomic(async () => {
      const kid = await ownKid(parentId, kidId);
      const parent = await getUser(parentId);
      if (parent.balance_cents < amount) {
        throw new HttpError(400, 'insufficient_funds', `You have ${money(parent.balance_cents)} available. Add funds to send ${money(amount)}.`);
      }
      await transfer(parent, kid, amount, { fromKind: 'send', toKind: 'receive', note });
      await notify(kid.id, {
        icon: '💸',
        title: `${actorName(parent)} sent you ${money(amount)}`,
        body: note,
        link: '#/',
      });
      await tellOtherParents(parentId, { icon: '💸', title: `${actorName(parent)} sent ${kid.name} ${money(amount)}`, body: note, link: '#/activity' });
      return { balanceCents: (await getUser(parentId)).balance_cents, kidBalanceCents: (await getUser(kidId)).balance_cents };
    });
  }

  async function takeBack(parentId, kidId, amount, note) {
    return atomic(async () => {
      const kid = await ownKid(parentId, kidId);
      const parent = await getUser(parentId);
      if (kid.balance_cents < amount) {
        throw new HttpError(400, 'insufficient_funds', `${kid.name} only has ${money(kid.balance_cents)} available to take back.`);
      }
      await transfer(kid, parent, amount, { fromKind: 'takeback_out', toKind: 'takeback_in', note });
      await notify(kid.id, {
        icon: '↩️',
        title: `${actorName(parent)} took back ${money(amount)}`,
        body: note,
        link: '#/activity',
      });
      await tellOtherParents(parentId, { icon: '↩️', title: `${actorName(parent)} took back ${money(amount)} from ${kid.name}`, body: note, link: '#/activity' });
      return { balanceCents: (await getUser(parentId)).balance_cents, kidBalanceCents: (await getUser(kidId)).balance_cents };
    });
  }

  async function createKid(parent, { name, username, passwordHash, avatar, color }) {
    return atomic(async () => {
      const count = (await q("SELECT COUNT(*) AS n FROM users WHERE parent_id = ? AND role = 'kid'").get(parent.id)).n;
      if (count >= MAX_KIDS) throw new HttpError(400, 'limit', `You can have up to ${MAX_KIDS} kids on one account.`);
      if (await q('SELECT 1 FROM users WHERE username = ?').get(username)) {
        throw new HttpError(409, 'username_taken', 'That username is taken. Try another.');
      }
      const info = await q(
        `INSERT INTO users (role, name, username, password_hash, parent_id, avatar, color, timezone, created_at)
         VALUES ('kid', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(name, username, passwordHash, parent.id, avatar, color, parent.timezone, nowIso());
      const kidId = Number(info.lastInsertRowid);
      await q('INSERT INTO kid_controls (kid_id) VALUES (?)').run(kidId);
      await notify(kidId, { icon: '👋', title: `Welcome to Nestly, ${name}!`, body: `${actorName(parent)} set up your account.`, link: '#/' });
      await tellOtherParents(parent.id, { icon: '🧒', title: `${actorName(parent)} added ${name} to the family`, link: `#/kid/${kidId}` });
      await core.logFamily(parent.id, { icon: '🧒', kidId, text: `Added ${name} to the family` });
      return kidId;
    });
  }

  async function updateKid(parentId, kidId, { name, avatar, color }) {
    const before = await ownKid(parentId, kidId);
    await q('UPDATE users SET name = ?, avatar = ?, color = ? WHERE id = ?').run(name, avatar, color, kidId);
    await core.logFamily(parentId, { icon: '✏️', kidId, text: before.name === name ? `Changed ${name}’s look` : `Renamed ${before.name} to ${name}` });
  }

  /** Closes a kid's account; anything they still hold goes back to the parent. */
  async function removeKid(parentId, kidId) {
    return atomic(async () => {
      const kid = await ownKid(parentId, kidId);
      const saved = (await q("SELECT COALESCE(SUM(saved_cents), 0) AS s FROM goals WHERE kid_id = ? AND status = 'active'").get(kidId)).s;
      const returned = kid.balance_cents + saved;
      if (returned > 0) {
        await post(parentId, { kind: 'closed_in', amount: returned, counterparty: kid, note: `Closed ${kid.name}'s account` });
      }
      await core.data.purgeKids([kid]); // explicit deletes, children first (see data.js)
      await core.logFamily(parentId, { icon: '👋', text: `Removed ${kid.name}’s account${returned > 0 ? ` (${money(returned)} came back to you)` : ''}` });
      return { returnedCents: returned };
    });
  }

  // ───────────────────────── requests ─────────────────────────

  async function createRequest(kidId, amount, reason) {
    return atomic(async () => {
      const kid = await getUser(kidId);
      const controls = await controlsRow(kidId);
      if (controls.max_request_cents != null && amount > controls.max_request_cents) {
        throw new HttpError(400, 'over_cap', `Your parent lets you ask for up to ${money(controls.max_request_cents)} at a time.`);
      }
      const pending = (await q("SELECT COUNT(*) AS n FROM money_requests WHERE kid_id = ? AND status = 'pending'").get(kidId)).n;
      if (pending >= MAX_PENDING_REQUESTS) {
        throw new HttpError(400, 'too_many_requests', 'You already have a few requests waiting. Hang tight!');
      }
      const info = await q('INSERT INTO money_requests (kid_id, amount_cents, reason, created_at) VALUES (?, ?, ?, ?)').run(kidId, amount, reason, nowIso());
      await notify(kid.parent_id, {
        icon: '🙋',
        mail: true,
        family: true,
        title: `${kid.name} asked for ${money(amount)}`,
        body: reason,
        link: '#/requests',
      });
      return Number(info.lastInsertRowid);
    });
  }

  async function cancelRequest(kidId, requestId) {
    const info = await q("UPDATE money_requests SET status = 'cancelled', decided_at = ? WHERE id = ? AND kid_id = ? AND status = 'pending'").run(
      nowIso(),
      requestId,
      kidId,
    );
    if (!info.changes) throw notFound('That request');
  }

  async function decideRequest(parentId, requestId, approve, responseNote) {
    return atomic(async () => {
      const req = await q(
        `SELECT r.*, k.name AS kid_name FROM money_requests r JOIN users k ON k.id = r.kid_id
         WHERE r.id = ? AND k.parent_id = ?`,
      ).get(requestId, parentId);
      if (!req) throw notFound('That request');
      if (req.status !== 'pending') throw new HttpError(409, 'already_decided', 'That request was already answered.');
      const parent = await getUser(parentId);
      if (approve) {
        if (parent.balance_cents < req.amount_cents) {
          throw new HttpError(400, 'insufficient_funds', `You have ${money(parent.balance_cents)} available. Add funds to approve ${money(req.amount_cents)}.`);
        }
        await transfer(parent, await getUser(req.kid_id), req.amount_cents, {
          fromKind: 'send',
          toKind: 'receive',
          note: `Request: ${req.reason}`,
        });
      }
      await q('UPDATE money_requests SET status = ?, response_note = ?, decided_at = ? WHERE id = ?').run(
        approve ? 'approved' : 'declined',
        responseNote,
        nowIso(),
        requestId,
      );
      await notify(req.kid_id, {
        icon: approve ? '✅' : '🙅',
        title: approve ? `${actorName(parent)} said yes to ${money(req.amount_cents)}!` : `${actorName(parent)} said not this time`,
        body: responseNote || req.reason,
        link: '#/ask',
      });
      await tellOtherParents(parentId, {
        icon: approve ? '✅' : '🙅',
        title: `${actorName(parent)} ${approve ? 'approved' : 'declined'} ${req.kid_name}’s request for ${money(req.amount_cents)}`,
        body: req.reason,
        link: '#/requests',
      });
      await core.logFamily(parentId, { icon: approve ? '✅' : '🙅', kidId: req.kid_id, text: `${approve ? 'Approved' : 'Declined'} ${req.kid_name}’s request for ${money(req.amount_cents)} (${req.reason})` });
      return { balanceCents: (await getUser(parentId)).balance_cents };
    });
  }

  // ───────────────────────── allowance engine ─────────────────────────

  /** Pays every allowance that is due. Safe to call as often as you like, from any number of processes. */
  async function runAllowances() {
    const now = clock();
    // A calendar date in any time zone is within a day of the UTC date, so anything later than that can't be due yet.
    const horizon = addDays(dateInZone(now, 'UTC'), 1);
    const rows = await q(
      `SELECT c.kid_id, k.name AS kid_name, k.parent_id, p.name AS parent_name, p.timezone
       FROM kid_controls c JOIN users k ON k.id = c.kid_id JOIN users p ON p.id = k.parent_id
       WHERE c.allowance_active = 1 AND c.allowance_next IS NOT NULL AND c.allowance_next <= ?`,
    ).all(horizon);
    const paid = [];
    for (const r of rows) {
      const today = dateInZone(now, r.timezone);
      try {
        await atomic(async () => {
          // Re-read inside the transaction: another process may have paid (or the parent may have changed) this
          // allowance since the list above was fetched, and paying twice must be impossible.
          const c = await controlsRow(r.kid_id);
          if (!c || !c.allowance_active || !c.allowance_next || c.allowance_next > today) return;
          const parent = await getUser(r.parent_id);
          if (parent.balance_cents < c.allowance_cents) {
            // Retry on the next tick, but only tell the parent once per missed date.
            if (c.allowance_fail_notified !== c.allowance_next) {
              await notify(r.parent_id, {
                icon: '⚠️',
                        mail: true,
                family: true,
                title: `${r.kid_name}'s allowance is waiting`,
                body: `You need ${money(c.allowance_cents)} in your balance to pay it. Add funds and it will go out automatically.`,
                link: '#/funding',
              });
              await q('UPDATE kid_controls SET allowance_fail_notified = ? WHERE kid_id = ?').run(c.allowance_next, r.kid_id);
            }
            return;
          }
          const kid = await getUser(r.kid_id);
          await transfer(parent, kid, c.allowance_cents, {
            fromKind: 'allowance_out',
            toKind: 'allowance_in',
            note: c.allowance_freq === 'monthly' ? 'Monthly allowance' : c.allowance_freq === 'biweekly' ? 'Biweekly allowance' : 'Weekly allowance',
          });
          // Missed periods (e.g. nobody visited for a while) are not paid retroactively.
          let next = advance(c.allowance_next, c.allowance_freq, c.allowance_day);
          while (next <= today) next = advance(next, c.allowance_freq, c.allowance_day);
          await q('UPDATE kid_controls SET allowance_next = ?, allowance_fail_notified = NULL WHERE kid_id = ?').run(next, r.kid_id);
          // "Save first": a share the parent chose goes straight into the kid's first unfinished goal. It's part of the allowance
          // (nothing is added), and if there's no goal to put it in, the kid simply keeps all of it.
          let toGoal = null;
          if (c.autosave_pct > 0) {
            // Whatever happens here, the allowance itself has been paid and must stay paid.
            try {
              const g = await q("SELECT * FROM goals WHERE kid_id = ? AND status = 'active' AND kind = 'save' AND saved_cents < target_cents ORDER BY id LIMIT 1").get(r.kid_id);
              if (g) {
                const amt = Math.min(Math.floor((c.allowance_cents * c.autosave_pct) / 100), g.target_cents - g.saved_cents);
                if (amt > 0) {
                  await saveToGoal(r.kid_id, g.id, amt);
                  toGoal = { name: g.name, cents: amt };
                }
              }
            } catch (err) {
              if (!(err instanceof HttpError)) throw err; // a rule said no (nothing was written); anything else is a real problem
              toGoal = null;
            }
          }
          await notify(r.kid_id, { icon: '🎉', title: `Allowance day! ${money(c.allowance_cents)} arrived`, body: toGoal ? `From ${parent.name}. ${money(toGoal.cents)} went straight into “${toGoal.name}”.` : `From ${parent.name}`, link: '#/' });
          paid.push({ kidId: r.kid_id, cents: c.allowance_cents });
        });
      } catch (err) {
        console.error('Allowance payment failed for kid', r.kid_id, err);
      }
    }
    return paid;
  }

  // ───────────────────────── kid actions ─────────────────────────

  async function spend(kidId, amount, category, note, { approved = false } = {}) {
    oneOf(category, CATEGORIES, { field: 'Category' });
    return atomic(async () => {
      const kid = await getUser(kidId);
      const controls = await controlsRow(kidId);
      if (controls.frozen) {
        throw new HttpError(403, 'frozen', 'Spending is paused by your parent right now.');
      }
      if (!approved && controls.approval_over_cents != null && amount >= controls.approval_over_cents) {
        const askName = (await getUser(kid.parent_id)).name;
        throw new HttpError(409, 'needs_approval', `Purchases of ${money(controls.approval_over_cents)} or more need ${askName}’s OK first.`, { thresholdCents: controls.approval_over_cents });
      }
      if (kid.balance_cents < amount) {
        throw new HttpError(400, 'insufficient_funds', `You only have ${money(kid.balance_cents)} to spend.`);
      }
      if (controls.weekly_limit_cents != null) {
        const { spentCents } = await spendWindow(kidId);
        const remaining = Math.max(0, controls.weekly_limit_cents - spentCents);
        if (amount > remaining) {
          throw new HttpError(
            400,
            'over_limit',
            remaining === 0
              ? `You've reached your weekly spending limit of ${money(controls.weekly_limit_cents)}.`
              : `That's over your weekly limit. You can spend ${money(remaining)} more this week.`,
            { remainingCents: remaining },
          );
        }
      }
      await post(kidId, { kind: 'spend', amount: -amount, category, note });
      // An approved purchase is announced by the approval itself.
      if (!approved) {
        await notify(kid.parent_id, {
          icon: CATEGORY_EMOJI[category],
          family: true,
          title: `${kid.name} spent ${money(amount)}`,
          body: note || category[0].toUpperCase() + category.slice(1),
          link: `#/kids/${kidId}`,
        });
      }
      return { balanceCents: (await getUser(kidId)).balance_cents };
    });
  }

  async function goalRow(kidId, goalId) {
    const g = await q('SELECT * FROM goals WHERE id = ? AND kid_id = ?').get(goalId, kidId);
    if (!g) throw notFound('That goal');
    return g;
  }

  async function createGoal(kidId, { name, emoji, targetCents, targetDate = null, kind = 'save' }) {
    oneOf(kind, ['save', 'give'], { field: 'Goal type' });
    return atomic(async () => {
      const date = await core.planning.checkGoalDate(await getUser(kidId), targetDate);
      const n = (await q("SELECT COUNT(*) AS n FROM goals WHERE kid_id = ? AND status = 'active'").get(kidId)).n;
      if (n >= MAX_ACTIVE_GOALS) throw new HttpError(400, 'limit', `You can chase up to ${MAX_ACTIVE_GOALS} goals at once.`);
      const info = await q('INSERT INTO goals (kid_id, name, emoji, target_cents, target_date, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        kidId,
        name,
        emoji,
        targetCents,
        date,
        kind,
        nowIso(),
      );
      await core.awardBadges(kidId);
      return Number(info.lastInsertRowid);
    });
  }

  async function saveToGoal(kidId, goalId, amount) {
    return atomic(async () => {
      const kid = await getUser(kidId);
      const goal = await goalRow(kidId, goalId);
      if (goal.status !== 'active') throw new HttpError(400, 'goal_closed', 'That goal is already finished.');
      const room = goal.target_cents - goal.saved_cents;
      if (amount > room) {
        throw new HttpError(400, 'over_target', room === 0 ? 'This goal is already fully funded!' : `You only need ${money(room)} more for this goal.`);
      }
      if (kid.balance_cents < amount) {
        throw new HttpError(400, 'insufficient_funds', `You only have ${money(kid.balance_cents)} to save.`);
      }
      await q('UPDATE goals SET saved_cents = saved_cents + ? WHERE id = ?').run(amount, goalId);
      await post(kidId, { kind: 'goal_save', amount: -amount, counterparty: { id: null, name: goal.name }, goalId });
      const now = await goalRow(kidId, goalId);
      await core.awardBadges(kidId);
      return { reached: now.saved_cents >= now.target_cents };
    });
  }

  async function withdrawFromGoal(kidId, goalId, amount) {
    return atomic(async () => {
      const goal = await goalRow(kidId, goalId);
      if (goal.status !== 'active') throw new HttpError(400, 'goal_closed', 'That goal is already finished.');
      if (goal.saved_cents < amount) {
        throw new HttpError(400, 'insufficient_funds', `Only ${money(goal.saved_cents)} is saved in this goal.`);
      }
      await q('UPDATE goals SET saved_cents = saved_cents - ? WHERE id = ?').run(amount, goalId);
      await post(kidId, { kind: 'goal_release', amount, counterparty: { id: null, name: goal.name }, goalId });
    });
  }

  async function purchaseGoal(kidId, goalId) {
    return atomic(async () => {
      const kid = await getUser(kidId);
      const goal = await goalRow(kidId, goalId);
      if (goal.status !== 'active') throw new HttpError(400, 'goal_closed', 'That goal is already finished.');
      if ((await controlsRow(kidId)).frozen) throw new HttpError(403, 'frozen', 'Spending is paused by your parent right now.');
      if (goal.saved_cents < goal.target_cents) {
        throw new HttpError(400, 'not_funded', `Save ${money(goal.target_cents - goal.saved_cents)} more first.`);
      }
      await q("UPDATE goals SET status = 'purchased', closed_at = ? WHERE id = ?").run(nowIso(), goalId);
      const giving = goal.kind === 'give';
      await post(kidId, {
        kind: 'goal_purchase',
        amount: -goal.saved_cents,
        delta: 0,
        counterparty: { id: null, name: goal.name },
        category: giving ? 'giving' : null,
        goalId,
      });
      await notify(kid.parent_id, {
        icon: goal.emoji,
        family: true,
        title: giving ? `${kid.name} gave to "${goal.name}"` : `${kid.name} bought "${goal.name}"`,
        body: giving ? `They saved up ${money(goal.saved_cents)} to give. 💝` : `They saved up ${money(goal.saved_cents)} for it. 🎉`,
        link: `#/kids/${kidId}`,
      });
      await core.awardBadges(kidId);
    });
  }

  async function cancelGoal(kidId, goalId) {
    return atomic(async () => {
      const goal = await goalRow(kidId, goalId);
      if (goal.status !== 'active') throw new HttpError(400, 'goal_closed', 'That goal is already finished.');
      if (goal.saved_cents > 0) {
        await post(kidId, { kind: 'goal_release', amount: goal.saved_cents, counterparty: { id: null, name: goal.name }, goalId });
      }
      await q("UPDATE goals SET status = 'cancelled', saved_cents = 0, closed_at = ? WHERE id = ?").run(nowIso(), goalId);
    });
  }

  // ───────────────────────── read models ─────────────────────────

  const goalDto = (g, today = null) => ({
    id: g.id,
    name: g.name,
    emoji: g.emoji,
    targetCents: g.target_cents,
    savedCents: g.saved_cents,
    status: g.status,
    createdAt: g.created_at,
    closedAt: g.closed_at,
    targetDate: g.target_date ?? null,
    plan: today ? goalPlan(g, today) : null,
    kind: g.kind ?? 'save',
    helpAskedAt: g.help_asked_at ?? null,
  });

  const countOf = async (sql, ...args) => (await q(sql).get(...args)).n;

  async function goalsFor(kidId) {
    const rows = await q(
      `SELECT * FROM goals WHERE kid_id = ? AND status != 'cancelled'
       ORDER BY (status = 'active') DESC, COALESCE(closed_at, created_at) DESC, id DESC LIMIT 40`,
    ).all(kidId);
    const today = dateInZone(clock(), await parentZone(await getUser(kidId)));
    return rows.map((g) => goalDto(g, today));
  }

  async function kidSummary(kid) {
    const [controlsRowData, window, goals, pending] = await Promise.all([
      controlsRow(kid.id),
      spendWindow(kid.id),
      q("SELECT COALESCE(SUM(saved_cents), 0) AS s, COUNT(*) AS n FROM goals WHERE kid_id = ? AND status = 'active'").get(kid.id),
      countOf("SELECT COUNT(*) AS n FROM money_requests WHERE kid_id = ? AND status = 'pending'", kid.id),
    ]);
    return {
      id: kid.id,
      name: kid.name,
      username: kid.username,
      avatar: kid.avatar,
      color: kid.color,
      balanceCents: kid.balance_cents,
      savedCents: goals.s,
      activeGoals: goals.n,
      spent7dCents: window.spentCents,
      freesUpAt: window.freesUpAt,
      pendingRequests: pending,
      ...controlsDto(controlsRowData),
    };
  }

  function txDto(r) {
    return {
      id: r.id,
      kind: r.kind,
      amountCents: r.amount_cents,
      counterparty: r.counterparty_name,
      counterpartyId: r.counterparty_id,
      note: r.note,
      category: r.category,
      goalId: r.goal_id,
      createdAt: r.created_at,
      ...(r.actor_name ? { by: r.actor_name } : {}), // a co-parent did this on the family's account
      ...(r.owner_id ? { owner: { id: r.owner_id, name: r.owner_name, avatar: r.owner_avatar, color: r.owner_color, role: r.owner_role } } : {}),
    };
  }

  /**
   * Optional narrowing for an activity list: free-text `search` (names, notes, categories and what kind of entry it
   * is), `direction` ('in' or 'out') and a look-back window of `days`.
   */
  function filterSql({ search = null, direction = null, days = null } = {}, { ownerName = false } = {}) {
    const sql = [];
    const args = [];
    if (search) {
      // SQLite's LIKE ignores case for plain ASCII only, so for anything else (École, Émile…) also try the common
      // spellings of the same word: as typed, all lower, all upper, and capitalised.
      const escape = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);
      const lower = search.toLowerCase();
      const variants = /^[\x00-\x7f]*$/.test(search) ? [search] : [...new Set([search, lower, search.toUpperCase(), lower.charAt(0).toUpperCase() + lower.slice(1)])];
      const patterns = variants.map((v) => `%${escape(v)}%`);
      const fields = [`COALESCE(t.note, '')`, `COALESCE(t.counterparty_name, '')`, `COALESCE(t.category, '')`, `REPLACE(t.kind, '_', ' ')`];
      if (ownerName) fields.push('u.name'); // the family list joins the account holder as `u`
      sql.push(`(${fields.flatMap((f) => patterns.map(() => `${f} LIKE ? ESCAPE '\\'`)).join(' OR ')})`);
      fields.forEach(() => args.push(...patterns));
    }
    if (direction === 'in') sql.push('t.amount_cents > 0');
    if (direction === 'out') sql.push('t.amount_cents < 0');
    if (days) {
      sql.push('t.created_at >= ?');
      args.push(new Date(clock().getTime() - days * DAY_MS).toISOString());
    }
    return { sql, args };
  }

  /** The parent's view of everything happening in the family, newest first. */
  async function familyActivity(parentId, { kidId = null, before = null, limit = 30, ...filters } = {}) {
    const kindList = KID_ONLY_KINDS.map(() => '?').join(',');
    const where = [];
    const args = [];
    if (kidId) {
      where.push(`((t.user_id = ? AND t.kind IN (${kindList})) OR (t.user_id = ? AND t.counterparty_id = ?))`);
      args.push(kidId, ...KID_ONLY_KINDS, parentId, kidId);
    } else {
      where.push(`(t.user_id = ? OR (u.parent_id = ? AND t.kind IN (${kindList})))`);
      args.push(parentId, parentId, ...KID_ONLY_KINDS);
    }
    if (before) {
      where.push('t.id < ?');
      args.push(before);
    }
    const f = filterSql(filters, { ownerName: true });
    where.push(...f.sql);
    args.push(...f.args);
    const rows = await q(
      `SELECT t.*, u.id AS owner_id, u.name AS owner_name, u.avatar AS owner_avatar, u.color AS owner_color, u.role AS owner_role, a.name AS actor_name
       FROM transactions t JOIN users u ON u.id = t.user_id LEFT JOIN users a ON a.id = t.actor_id
       WHERE ${where.join(' AND ')} ORDER BY t.id DESC LIMIT ?`,
    ).all(...args, limit + 1);
    const items = rows.slice(0, limit).map(txDto);
    return { items, nextBefore: rows.length > limit ? items[items.length - 1].id : null };
  }

  async function kidActivity(kidId, { before = null, limit = 30, ...filters } = {}) {
    const where = ['t.user_id = ?'];
    const args = [kidId];
    if (before) {
      where.push('t.id < ?');
      args.push(before);
    }
    const f = filterSql(filters);
    where.push(...f.sql);
    args.push(...f.args);
    const rows = await q(`SELECT t.* FROM transactions t WHERE ${where.join(' AND ')} ORDER BY t.id DESC LIMIT ?`).all(...args, limit + 1);
    const items = rows.slice(0, limit).map(txDto);
    return { items, nextBefore: rows.length > limit ? items[items.length - 1].id : null };
  }

  function requestDto(r) {
    return {
      id: r.id,
      amountCents: r.amount_cents,
      reason: r.reason,
      status: r.status,
      responseNote: r.response_note,
      createdAt: r.created_at,
      decidedAt: r.decided_at,
      ...(r.kid_name ? { kid: { id: r.kid_id, name: r.kid_name, avatar: r.kid_avatar, color: r.kid_color } } : {}),
    };
  }

  async function requestsForParent(parentId, { status = null, limit = 50 } = {}) {
    const rows = await q(
      `SELECT r.*, k.name AS kid_name, k.avatar AS kid_avatar, k.color AS kid_color
       FROM money_requests r JOIN users k ON k.id = r.kid_id
       WHERE k.parent_id = ? ${status ? 'AND r.status = ?' : ''}
       ORDER BY (r.status = 'pending') DESC, r.id DESC LIMIT ?`,
    ).all(...(status ? [parentId, status, limit] : [parentId, limit]));
    return rows.map(requestDto);
  }

  async function requestsForKid(kidId, limit = 20) {
    const rows = await q("SELECT * FROM money_requests WHERE kid_id = ? ORDER BY (status = 'pending') DESC, id DESC LIMIT ?").all(kidId, limit);
    return rows.map(requestDto);
  }

  async function parentOverview(parentId) {
    const [parent, kidRows, depositRow, pendingRequests, recent, pendingChores, choreRow, ruleRow, offers, approvals] = await Promise.all([
      getUser(parentId),
      q("SELECT * FROM users WHERE parent_id = ? AND role = 'kid' ORDER BY id").all(parentId),
      q("SELECT 1 AS x FROM transactions WHERE user_id = ? AND kind = 'deposit' LIMIT 1").get(parentId),
      requestsForParent(parentId, { status: 'pending' }),
      familyActivity(parentId, { limit: 8 }),
      core.chores.pendingClaimsForParent(parentId, 20),
      q("SELECT 1 AS x FROM chores WHERE parent_id = ? LIMIT 1").get(parentId),
      q('SELECT 1 AS x FROM house_rules WHERE parent_id = ? LIMIT 1').get(parentId),
      core.planning.offersForParent(parentId),
      core.approvals.approvalsForParent(parentId),
    ]);
    const kids = await Promise.all(kidRows.map(kidSummary));
    return {
      balanceCents: parent.balance_cents,
      kids,
      totals: {
        kidsBalanceCents: kids.reduce((s, k) => s + k.balanceCents, 0),
        kidsSavedCents: kids.reduce((s, k) => s + k.savedCents, 0),
        spent7dCents: kids.reduce((s, k) => s + k.spent7dCents, 0),
      },
      pendingRequests,
      pendingChores,
      pendingOffers: offers.pending,
      pendingApprovals: approvals.pending,
      recent: recent.items,
      onboarding: {
        funds: !!depositRow || parent.balance_cents > 0,
        kid: kids.length > 0,
        allowance: kids.some((k) => k.allowance.active),
        chore: !!choreRow,
        rules: !!ruleRow,
      },
    };
  }

  async function kidDetail(parentId, kidId) {
    const kid = await ownKid(parentId, kidId);
    const zone = await parentZone(kid);
    const days = 14;
    const today = dateInZone(clock(), zone);
    const buckets = new Map();
    for (let i = days - 1; i >= 0; i--) buckets.set(addDays(today, -i), 0);
    const since = new Date(clock().getTime() - (days + 1) * DAY_MS).toISOString();
    const [spends, summary, goals, recent, requests, badges, allPendingChores, learning, cheers, progress] = await Promise.all([
      q("SELECT amount_cents, created_at FROM transactions WHERE user_id = ? AND kind = 'spend' AND created_at > ?").all(kidId, since),
      kidSummary(kid),
      goalsFor(kidId),
      familyActivity(parentId, { kidId, limit: 10 }),
      requestsForKid(kidId, 5),
      core.badges.badgesFor(kidId),
      core.chores.pendingClaimsForParent(parentId, 100),
      core.lessons.lessonsFor(kidId),
      core.family.kudosForKid(kidId, 5),
      core.progress.snapshot(kidId),
    ]);
    for (const r of spends) {
      const d = dateInZone(new Date(r.created_at), zone);
      if (buckets.has(d)) buckets.set(d, buckets.get(d) - r.amount_cents);
    }
    return {
      kid: summary,
      goals,
      spendByDay: [...buckets].map(([date, spentCents]) => ({ date, spentCents })),
      recent: recent.items,
      requests,
      badges,
      pendingChores: allPendingChores.filter((c) => c.kid.id === kidId),
      learning,
      progress,
      cheers,
      today,
    };
  }

  async function kidOverview(kidId) {
    const kid = await getUser(kidId);
    const parent = await getUser(kid.parent_id);
    const progress = (await core.progress.evaluate(kidId)).snapshot; // also catches up on anything finished since last look
    const recap = await core.recap.kidRecap(kidId);
    const [summary, goals, recent, requests, badges, chores, learning, cheers, rules] = await Promise.all([
      kidSummary(kid),
      goalsFor(kidId),
      kidActivity(kidId, { limit: 6 }),
      requestsForKid(kidId, 10),
      core.badges.badgesFor(kidId),
      core.chores.choresForKid(kidId),
      core.lessons.lessonsFor(kidId),
      core.family.kudosForKid(kidId, 4),
      core.family.rulesFor(kid.parent_id),
    ]);
    return {
      kid: summary,
      parentName: parent.name,
      goals,
      recent: recent.items,
      requests,
      badges,
      chores,
      learning: { passedCount: learning.passedCount, total: learning.total, streak: learning.streak, doneToday: learning.doneToday },
      progress,
      recap,
      cheers,
      offers: await core.planning.offersForKid(kidId, 6),
      approvals: await core.approvals.approvalsForKid(kidId, 6),
      rules: rules.map((r) => r.text),
      today: dateInZone(clock(), parent.timezone),
    };
  }

  async function listNotifications(userId, limit = 30) {
    const [rows, unread] = await Promise.all([
      q('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit),
      countOf('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read = 0', userId),
    ]);
    const items = rows.map((n) => ({ id: n.id, icon: n.icon, title: n.title, body: n.body, link: n.link, read: !!n.read, createdAt: n.created_at }));
    return { items, unread };
  }

  async function markNotificationsRead(userId) {
    await q('UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0').run(userId);
  }

  async function pendingRequestCount(parentId) {
    const [requests, chores, offers, approvals] = await Promise.all([
      countOf("SELECT COUNT(*) AS n FROM money_requests r JOIN users k ON k.id = r.kid_id WHERE k.parent_id = ? AND r.status = 'pending'", parentId),
      countOf("SELECT COUNT(*) AS n FROM chore_claims cc JOIN chores c ON c.id = cc.chore_id WHERE c.parent_id = ? AND cc.status = 'pending'", parentId),
      core.planning.pendingOfferCount(parentId),
      core.approvals.pendingApprovalCount(parentId),
    ]);
    return requests + chores + offers + approvals;
  }

  function unreadCount(userId) {
    return countOf('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read = 0', userId);
  }

  // ───────────────────────── feature modules ─────────────────────────
  // Each module gets the same small toolbox: the transaction wrapper, ledger helpers and lookups.
  const core = { log: console, db, q, atomic, clock, nowIso, post, transfer, notify, tellOtherParents, actor, actorName, getUser, ownKid, controlsRow, parentZone, notFound };
  core.badges = createBadges(core);
  core.awardBadges = core.badges.awardBadges;
  core.chores = createChores(core);
  core.lessons = createLessons(core);
  core.family = createFamily(core);
  core.data = createData(core);
  core.progress = createProgress(core);
  core.security = createSecurity(core, { dataKey });
  core.recap = createRecap(core);
  core.coparents = createCoParents(core);
  core.mail = createMail(core, mail ?? {});
  core.saveToGoal = saveToGoal;
  core.spend = spend;
  core.famlog = createFamilyLog(core);
  core.logFamily = core.famlog.logFamily;
  core.planning = createPlanning(core);
  core.approvals = createApprovals(core);
  core.payments = createPayments(core, payments);
  const insights = createInsights(core);

  /** Everything that should happen "on a schedule" (today: allowances). */
  async function runScheduled() {
    const result = { allowances: await runAllowances(), reminders: await core.chores.remindDue() };
    await core.famlog.cleanupLog();
    if (core.mail.available()) {
      result.digests = (await core.mail.sendDigests()).queued;
      await core.mail.flush({ max: 20 });
      await core.mail.cleanup();
    }
    return result;
  }

  return {
    ...core.chores,
    ...core.badges,
    ...core.lessons,
    ...core.family,
    ...core.progress,
    ...core.security,
    ...core.recap,
    ...core.coparents,
    ...core.planning,
    ...core.approvals,
    logFamily: core.logFamily,
    familyLog: core.famlog.familyLog,
    runAs,
    emailAvailable: core.mail.available,
    emailPrefs: core.mail.prefsOf,
    setEmailPrefs: core.mail.setPrefs,
    flushMail: core.mail.flush,
    takeMailDirty: core.mail.takeDirty,
    padMailResponse: core.mail.padResponse,
    startPasswordReset: core.mail.startReset,
    spendPasswordReset: core.mail.spendReset,
    passwordChangedNotice: core.mail.passwordChangedNotice,
    sendNowEmail: core.mail.sendNow,
    coParentIds,
    ...core.payments,
    ...insights,
    exportFamily: core.data.exportFamily,
    deleteAccount: core.data.deleteParent,
    runScheduled,
    atomic,
    getUser,
    ownKid,
    addFunds,
    sendMoney,
    takeBack,
    createKid,
    updateKid,
    removeKid,
    updateControls,
    createRequest,
    cancelRequest,
    decideRequest,
    runAllowances,
    spend,
    createGoal,
    saveToGoal,
    withdrawFromGoal,
    purchaseGoal,
    cancelGoal,
    parentOverview,
    kidDetail,
    kidOverview,
    kidActivity,
    familyActivity,
    requestsForParent,
    listNotifications,
    markNotificationsRead,
    unreadCount,
    pendingRequestCount,
  };
}
