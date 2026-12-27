// "Ask first" purchases. A parent can set an amount; a kid who wants to spend that much or more asks instead, and the purchase is
// only recorded once a parent says yes. Nothing is held in the meantime: the money stays in the kid's balance until the answer, and
// all of the usual rules (balance, weekly limit, paused spending) are checked again at that moment.

import { HttpError, money, oneOf, CATEGORIES } from './util.js';

export const MAX_PENDING_APPROVALS = 3;

export function createApprovals(core) {
  const { q, atomic, getUser, notify, tellOtherParents, actorName, controlsRow, nowIso, notFound } = core;

  const dto = (r) => ({
    id: r.id,
    kidId: r.kid_id,
    ...(r.kid_name ? { kidName: r.kid_name, avatar: r.kid_avatar, color: r.kid_color } : {}),
    amountCents: r.amount_cents,
    category: r.category,
    note: r.note,
    status: r.status,
    responseNote: r.response_note,
    createdAt: r.created_at,
    decidedAt: r.decided_at,
  });
  const SELECT = `SELECT a.*, k.name AS kid_name, k.avatar AS kid_avatar, k.color AS kid_color FROM spend_approvals a JOIN users k ON k.id = a.kid_id`;

  async function createApproval(kidId, { amountCents, category, note = null }) {
    oneOf(category, CATEGORIES, { field: 'Category' });
    return atomic(async () => {
      const kid = await getUser(kidId);
      const c = await controlsRow(kidId);
      if (c.approval_over_cents == null || amountCents < c.approval_over_cents) {
        throw new HttpError(400, 'no_approval_needed', 'You can spend that yourself. No need to ask.');
      }
      if (c.frozen) throw new HttpError(403, 'frozen', 'Spending is paused by your parent right now.');
      if (kid.balance_cents < amountCents) throw new HttpError(400, 'insufficient_funds', `You only have ${money(kid.balance_cents)} to spend.`);
      const pending = (await q("SELECT COUNT(*) AS n FROM spend_approvals WHERE kid_id = ? AND status = 'pending'").get(kidId)).n;
      if (pending >= MAX_PENDING_APPROVALS) throw new HttpError(400, 'limit', 'You already have a few waiting. Hang tight!');
      const info = await q('INSERT INTO spend_approvals (kid_id, amount_cents, category, note, created_at) VALUES (?, ?, ?, ?, ?)').run(kidId, amountCents, category, note, nowIso());
      await notify(kid.parent_id, {
        icon: '🛒',
        mail: true,
        family: true,
        title: `${kid.name} wants to spend ${money(amountCents)}`,
        body: note || category[0].toUpperCase() + category.slice(1),
        link: '#/requests',
      });
      return Number(info.lastInsertRowid);
    });
  }

  async function cancelApproval(kidId, id) {
    const done = await q("UPDATE spend_approvals SET status = 'cancelled', decided_at = ? WHERE id = ? AND kid_id = ? AND status = 'pending'").run(nowIso(), id, kidId);
    if (!done.changes) throw notFound('That one');
  }

  const forKid = async (kidId, limit = 6) => (await q(`${SELECT} WHERE a.kid_id = ? AND a.status != 'cancelled' ORDER BY (a.status = 'pending') DESC, a.id DESC LIMIT ?`).all(kidId, limit)).map(dto);

  async function forParent(parentId) {
    const pending = await q(`${SELECT} WHERE k.parent_id = ? AND a.status = 'pending' ORDER BY a.id`).all(parentId);
    const recent = await q(`${SELECT} WHERE k.parent_id = ? AND a.status IN ('approved', 'declined') ORDER BY a.decided_at DESC, a.id DESC LIMIT 10`).all(parentId);
    return { pending: pending.map(dto), recent: recent.map(dto) };
  }

  const pendingCount = async (parentId) =>
    (await q("SELECT COUNT(*) AS n FROM spend_approvals a JOIN users k ON k.id = a.kid_id WHERE k.parent_id = ? AND a.status = 'pending'").get(parentId)).n;

  /** Yes records the purchase (all the usual checks apply right now); if one fails, the ask stays open and the parent is told why. */
  async function decideApproval(parentId, id, approve, { note = null } = {}) {
    return atomic(async () => {
      const row = await q(`${SELECT} WHERE a.id = ? AND k.parent_id = ?`).get(id, parentId);
      if (!row) throw notFound('That purchase');
      if (row.status !== 'pending') throw new HttpError(409, 'already_decided', 'That one was already answered.');
      const parent = await getUser(parentId);
      if (approve) {
        try {
          await core.spend(row.kid_id, row.amount_cents, row.category, row.note, { approved: true });
        } catch (err) {
          if (err instanceof HttpError && ['frozen', 'insufficient_funds', 'over_limit'].includes(err.code)) {
            // The messages are written to the kid ("your limit"); say them to a parent.
            const why = err.code === 'frozen' ? `Spending is paused for ${row.kid_name}.` : err.message.replace(/\bYou\b/g, 'They').replace(/\byour\b/g, 'their');
            throw new HttpError(400, err.code, `${row.kid_name} can't spend that right now. ${why}`);
          }
          throw err;
        }
      }
      await q('UPDATE spend_approvals SET status = ?, response_note = ?, decided_at = ? WHERE id = ?').run(approve ? 'approved' : 'declined', note, nowIso(), id);
      await notify(row.kid_id, {
        icon: approve ? '✅' : '🙅',
        title: approve ? `${actorName(parent)} said yes to your ${money(row.amount_cents)} purchase!` : `${actorName(parent)} said not this time`,
        body: note || row.note || null,
        link: '#/',
      });
      await tellOtherParents(parentId, { icon: approve ? '✅' : '🙅', title: `${actorName(parent)} ${approve ? 'approved' : 'declined'} ${row.kid_name}’s ${money(row.amount_cents)} purchase`, body: row.note, link: '#/requests' });
      await core.logFamily(parentId, { icon: approve ? '✅' : '🙅', kidId: row.kid_id, text: `${approve ? 'Approved' : 'Declined'} ${row.kid_name}’s ${money(row.amount_cents)} purchase${row.note ? ` (${row.note})` : ''}` });
      return { balanceCents: (await getUser(row.kid_id)).balance_cents };
    });
  }

  return { createApproval, cancelApproval, approvalsForKid: forKid, approvalsForParent: forParent, pendingApprovalCount: pendingCount, decideApproval };
}
