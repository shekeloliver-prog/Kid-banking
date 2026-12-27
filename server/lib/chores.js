// Chores: a parent assigns a chore to a kid with a reward; the kid says "I did it"; the parent approves and the
// reward moves from the parent's balance to the kid's. Approval is one transaction, so a chore can't pay twice.

import { HttpError, money } from './util.js';
import { dateInZone, addDays } from './dates.js';

export const CHORE_EMOJI = ['🧹', '🍽️', '🗑️', '🛏️', '🐕', '🌱', '🚗', '📚', '👕', '🧺', '🪥', '🧽'];
export const REPEATS = ['once', 'daily', 'weekly'];
export const MIN_REWARD_CENTS = 25;
export const MAX_REWARD_CENTS = 10_000;
const MAX_ACTIVE_CHORES = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function createChores(core) {
  const { q, atomic, notify, transfer, getUser, ownKid, nowIso, clock, parentZone, notFound, actorName } = core;

  const choreDto = (c, today = null) => ({
    id: c.id,
    kidId: c.kid_id,
    title: c.title,
    emoji: c.emoji,
    rewardCents: c.reward_cents,
    repeat: c.repeat,
    dueDate: c.due_date ?? null,
    // Only meaningful while it's still waiting to be done; `today` is the family's calendar day.
    overdue: !!(c.due_date && today && c.due_date < today),
    dueToday: !!(c.due_date && today && c.due_date === today),
  });

  /** A due date only makes sense for a one-off chore, and can't be set in the past. */
  async function checkDueDate(parentId, { repeat, dueDate }, existing = null) {
    if (!dueDate) return null;
    if (repeat !== 'once') throw new HttpError(400, 'invalid', 'Only one-time chores can have a due date.');
    const today = dateInZone(clock(), (await getUser(parentId)).timezone);
    if (dueDate < today && dueDate !== existing) throw new HttpError(400, 'invalid', 'Pick today or a day coming up for the due date.');
    return dueDate;
  }

  /** Single source of truth for "can this kid claim it right now?" — used by both the list and the claim. */
  function availability(chore, latest, zone) {
    if (latest?.status === 'pending') return { state: 'pending', reason: 'Waiting for your parent to check' };
    if (latest?.status === 'approved') {
      const now = clock();
      if (chore.repeat === 'daily' && dateInZone(new Date(latest.created_at), zone) === dateInZone(now, zone)) {
        return { state: 'cooldown', reason: 'Done for today — back tomorrow!' };
      }
      if (chore.repeat === 'weekly' && now.getTime() - new Date(latest.created_at).getTime() < 7 * DAY_MS) {
        return { state: 'cooldown', reason: 'Done for this week' };
      }
    }
    return { state: 'available', reason: null };
  }

  const latestClaim = (choreId) =>
    q("SELECT * FROM chore_claims WHERE chore_id = ? AND status IN ('pending', 'approved') ORDER BY id DESC LIMIT 1").get(choreId);

  async function ownChore(parentId, choreId) {
    const c = await q("SELECT * FROM chores WHERE id = ? AND parent_id = ? AND status = 'active'").get(choreId, parentId);
    if (!c) throw notFound('That chore');
    return c;
  }

  async function createChore(parentId, kidId, { title, emoji, rewardCents, repeat, dueDate = null }) {
    return atomic(async () => {
      const kid = await ownKid(parentId, kidId);
      dueDate = await checkDueDate(parentId, { repeat, dueDate });
      const n = (await q("SELECT COUNT(*) AS n FROM chores WHERE kid_id = ? AND status = 'active'").get(kidId)).n;
      if (n >= MAX_ACTIVE_CHORES) throw new HttpError(400, 'limit', `${kid.name} already has ${MAX_ACTIVE_CHORES} chores. Remove one first.`);
      const info = await q('INSERT INTO chores (parent_id, kid_id, title, emoji, reward_cents, repeat, due_date, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        parentId,
        kidId,
        title,
        emoji,
        rewardCents,
        repeat,
        dueDate,
        nowIso(),
      );
      await core.logFamily(parentId, { icon: emoji, kidId, text: `Added the chore “${title}” for ${kid.name} (${money(rewardCents)})` });
      await notify(kidId, { icon: emoji, title: `New chore: ${title}`, body: `Earn ${money(rewardCents)}${repeat === 'once' ? '' : repeat === 'daily' ? ' every day' : ' every week'}${dueDate ? ' · it has a due date' : ''}`, link: '#/chores' });
      return info.lastInsertRowid;
    });
  }

  async function updateChore(parentId, choreId, { title, emoji, rewardCents, repeat, dueDate = null }) {
    const chore = await ownChore(parentId, choreId);
    dueDate = await checkDueDate(parentId, { repeat, dueDate }, chore.due_date);
    // A changed due date gets its reminder again.
    await q('UPDATE chores SET title = ?, emoji = ?, reward_cents = ?, repeat = ?, due_date = ?, reminded_on = CASE WHEN due_date IS ? THEN reminded_on ELSE NULL END WHERE id = ?').run(title, emoji, rewardCents, repeat, dueDate, dueDate, choreId);
    await core.logFamily(parentId, { icon: '✏️', kidId: chore.kid_id, text: `Changed the chore “${title}”${chore.reward_cents !== rewardCents ? ` (now ${money(rewardCents)})` : ''}` });
  }

  /** Removes a chore (history is kept). Anything still waiting on it is closed without payment. */
  async function archiveChore(parentId, choreId) {
    return atomic(async () => {
      const gone = await ownChore(parentId, choreId);
      await core.logFamily(parentId, { icon: '🗑️', kidId: gone.kid_id, text: `Removed the chore “${gone.title}”` });
      await q("UPDATE chore_claims SET status = 'rejected', response_note = 'This chore was removed', decided_at = ? WHERE chore_id = ? AND status = 'pending'").run(nowIso(), choreId);
      await q("UPDATE chores SET status = 'archived' WHERE id = ?").run(choreId);
    });
  }

  async function claimChore(kidId, choreId) {
    return atomic(async () => {
      const kid = await getUser(kidId);
      const chore = await q("SELECT * FROM chores WHERE id = ? AND kid_id = ? AND status = 'active'").get(choreId, kidId);
      if (!chore) throw notFound('That chore');
      const a = availability(chore, await latestClaim(choreId), await parentZone(kid));
      if (a.state === 'pending') throw new HttpError(409, 'already_claimed', 'You already told your parent about this one!');
      if (a.state === 'cooldown') throw new HttpError(400, 'not_yet', a.reason);
      const info = await q('INSERT INTO chore_claims (chore_id, kid_id, reward_cents, created_at) VALUES (?, ?, ?, ?)').run(choreId, kidId, chore.reward_cents, nowIso());
      await notify(kid.parent_id, { mail: true, family: true, icon: chore.emoji, title: `${kid.name} finished “${chore.title}”`, body: `Approve to pay ${money(chore.reward_cents)}`, link: '#/requests' });
      return info.lastInsertRowid;
    });
  }

  async function cancelClaim(kidId, claimId) {
    const info = await q("UPDATE chore_claims SET status = 'cancelled', decided_at = ? WHERE id = ? AND kid_id = ? AND status = 'pending'").run(nowIso(), claimId, kidId);
    if (!info.changes) throw notFound('That chore');
  }

  async function decideClaim(parentId, claimId, approve, responseNote) {
    return atomic(async () => {
      const claim = await q(
        `SELECT cc.*, c.title, c.emoji, c.repeat, c.id AS the_chore_id, k.name AS kid_name
         FROM chore_claims cc JOIN chores c ON c.id = cc.chore_id JOIN users k ON k.id = cc.kid_id
         WHERE cc.id = ? AND c.parent_id = ?`,
      ).get(claimId, parentId);
      if (!claim) throw notFound('That chore');
      if (claim.status !== 'pending') throw new HttpError(409, 'already_decided', 'That one was already checked.');
      const parent = await getUser(parentId);
      if (approve) {
        if (parent.balance_cents < claim.reward_cents) {
          throw new HttpError(400, 'insufficient_funds', `You have ${money(parent.balance_cents)} available. Add funds to pay ${money(claim.reward_cents)}.`);
        }
        await transfer(parent, await getUser(claim.kid_id), claim.reward_cents, { fromKind: 'chore_out', toKind: 'chore_in', note: `Chore: ${claim.title}` });
        if (claim.repeat === 'once') await q("UPDATE chores SET status = 'archived' WHERE id = ?").run(claim.the_chore_id);
      }
      await q('UPDATE chore_claims SET status = ?, response_note = ?, decided_at = ? WHERE id = ?').run(approve ? 'approved' : 'rejected', responseNote, nowIso(), claimId);
      await notify(claim.kid_id, {
        icon: approve ? '🎉' : '🔁',
        title: approve ? `${actorName(parent)} paid you ${money(claim.reward_cents)} for “${claim.title}”` : `“${claim.title}” needs another look`,
        body: responseNote || (approve ? 'Nice work!' : 'Give it another try.'),
        link: '#/chores',
      });
      if (approve) await core.awardBadges(claim.kid_id);
      await core.logFamily(parentId, { icon: approve ? '✅' : '🔁', kidId: claim.kid_id, text: `${approve ? `Paid ${claim.kid_name} ${money(claim.reward_cents)} for` : 'Sent back'} “${claim.title}”` });
      await core.tellOtherParents(parentId, {
        icon: approve ? '✅' : '🔁',
        title: `${actorName(parent)} ${approve ? `paid ${claim.kid_name} ${money(claim.reward_cents)} for` : 'sent back'} “${claim.title}”`,
        link: '#/chores',
      });
      return { balanceCents: (await getUser(parentId)).balance_cents };
    });
  }

  const claimDto = (r) => ({
    id: r.id,
    choreId: r.chore_id,
    title: r.title,
    emoji: r.emoji,
    rewardCents: r.reward_cents,
    status: r.status,
    responseNote: r.response_note,
    createdAt: r.created_at,
    decidedAt: r.decided_at,
    kid: { id: r.kid_id, name: r.kid_name, avatar: r.kid_avatar, color: r.kid_color },
  });

  const CLAIM_SELECT = `SELECT cc.*, c.title, c.emoji, k.name AS kid_name, k.avatar AS kid_avatar, k.color AS kid_color
    FROM chore_claims cc JOIN chores c ON c.id = cc.chore_id JOIN users k ON k.id = cc.kid_id`;

  async function pendingClaimsForParent(parentId, limit = 50) {
    return (await q(`${CLAIM_SELECT} WHERE c.parent_id = ? AND cc.status = 'pending' ORDER BY cc.id DESC LIMIT ?`).all(parentId, limit)).map(claimDto);
  }

  async function choresForParent(parentId) {
    const today = dateInZone(clock(), (await getUser(parentId)).timezone);
    const [rows, claims, recent] = await Promise.all([
      q(
        `SELECT c.*, k.name AS kid_name, k.avatar AS kid_avatar, k.color AS kid_color,
           (SELECT COUNT(*) FROM chore_claims cc WHERE cc.chore_id = c.id AND cc.status = 'approved') AS done_count
         FROM chores c JOIN users k ON k.id = c.kid_id
         WHERE c.parent_id = ? AND c.status = 'active' ORDER BY k.id, c.id`,
      ).all(parentId),
      pendingClaimsForParent(parentId),
      q(`${CLAIM_SELECT} WHERE c.parent_id = ? AND cc.status IN ('approved', 'rejected') ORDER BY cc.id DESC LIMIT 12`).all(parentId),
    ]);
    const pendingByChore = new Map(claims.map((c) => [c.choreId, c.id]));
    return {
      today, // the family's calendar day, so the due-date picker offers the right earliest date
      chores: rows.map((c) => ({
        ...choreDto(c, today),
        kid: { id: c.kid_id, name: c.kid_name, avatar: c.kid_avatar, color: c.kid_color },
        doneCount: c.done_count,
        pendingClaimId: pendingByChore.get(c.id) ?? null,
      })),
      claims,
      recent: recent.map(claimDto),
    };
  }

  async function choresForKid(kidId) {
    const kid = await getUser(kidId);
    const [zone, rows, latestRows] = await Promise.all([
      parentZone(kid),
      q("SELECT * FROM chores WHERE kid_id = ? AND status = 'active' ORDER BY id").all(kidId),
      // The newest pending-or-approved claim of every chore, in one query (not one per chore).
      q("SELECT * FROM chore_claims WHERE id IN (SELECT MAX(id) FROM chore_claims WHERE kid_id = ? AND status IN ('pending', 'approved') GROUP BY chore_id)").all(kidId),
    ]);
    const latestBy = new Map(latestRows.map((r) => [r.chore_id, r]));
    const today = dateInZone(clock(), zone);
    const withState = rows.map((c) => {
      const latest = latestBy.get(c.id);
      const a = availability(c, latest, zone);
      const dto = choreDto(c, today);
      return { ...dto, ...a, overdue: dto.overdue && a.state === 'available', claimId: latest?.status === 'pending' ? latest.id : null };
    });
    const recent = await q(
      `SELECT cc.*, c.title, c.emoji FROM chore_claims cc JOIN chores c ON c.id = cc.chore_id
       WHERE cc.kid_id = ? AND cc.status IN ('approved', 'rejected') ORDER BY cc.id DESC LIMIT 8`,
    ).all(kidId);
    const earned = (await q("SELECT COALESCE(SUM(reward_cents), 0) AS s FROM chore_claims WHERE kid_id = ? AND status = 'approved'").get(kidId)).s;
    return {
      chores: withState,
      earnedCents: earned,
      recent: recent.map((r) => ({ id: r.id, title: r.title, emoji: r.emoji, rewardCents: r.reward_cents, status: r.status, responseNote: r.response_note, decidedAt: r.decided_at })),
    };
  }

  /**
   * Reminders for chores with a due date: the kid is told on the day, the parent once if it slips past. Each is sent once
   * (reminded_on remembers which), and a chore that has already been done is left alone.
   */
  async function remindDue() {
    const from = addDays(dateInZone(clock(), 'UTC'), -3);
    const to = addDays(dateInZone(clock(), 'UTC'), 3);
    const rows = await q(
      `SELECT c.id, c.title, c.emoji, c.due_date, c.reminded_on, c.kid_id, c.parent_id, p.timezone AS tz, k.name AS kid_name
       FROM chores c JOIN users p ON p.id = c.parent_id JOIN users k ON k.id = c.kid_id
       WHERE c.status = 'active' AND c.due_date >= ? AND c.due_date <= ?
         AND NOT EXISTS (SELECT 1 FROM chore_claims cc WHERE cc.chore_id = c.id AND cc.status IN ('pending', 'approved'))`,
    ).all(from, to);
    let sent = 0;
    for (const c of rows) {
      const today = dateInZone(clock(), c.tz);
      const tag = c.due_date === today ? `due:${c.due_date}` : c.due_date < today ? `late:${c.due_date}` : null;
      if (!tag || c.reminded_on === tag) continue;
      await atomic(async () => {
        const won = await q('UPDATE chores SET reminded_on = ? WHERE id = ? AND (reminded_on IS NULL OR reminded_on != ?)').run(tag, c.id, tag);
        if (!won.changes) return;
        sent++;
        if (tag.startsWith('due:')) await notify(c.kid_id, { icon: c.emoji, title: `Due today: ${c.title}`, body: 'Tap “I did it!” when it’s finished.', link: '#/chores' });
        else await notify(c.parent_id, { mail: true, family: true, icon: '⏰', title: `${c.kid_name} hasn’t finished “${c.title}” yet`, body: 'It was due yesterday or earlier.', link: '#/chores' });
      });
    }
    return sent;
  }

  return { createChore, updateChore, archiveChore, claimChore, cancelClaim, decideClaim, choresForParent, choresForKid, pendingClaimsForParent, remindDue };
}
