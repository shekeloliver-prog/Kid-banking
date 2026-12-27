// Sharing a family with a second parent. The family stays ONE account: the owner's balance, kids, plan and card. A co-parent is
// their own login (own password, two-factor, devices and notifications) that works on the owner's family. Co-parents are
// brought in with a one-time invite code and can be removed by the owner, or leave by themselves.

import { createHash, randomBytes } from 'node:crypto';
import { HttpError } from './util.js';

export const MAX_CO_PARENTS = 3;
export const MAX_PENDING_INVITES = 5;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** Codes are typed from a message, so be forgiving about case, spaces and dashes. */
export const normaliseInvite = (text) => String(text ?? '').toUpperCase().replace(/[\s-]/g, '');
export const validInviteShape = (norm) => /^[A-HJ-NP-Z2-9]{10}$/.test(norm);

export function createCoParents(core) {
  const { q, atomic, getUser, nowIso, clock, notify } = core;

  const newCode = () => {
    const raw = Array.from(randomBytes(10), (b) => ALPHABET[b % 32]).join('');
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  };

  /** The owner, then every co-parent, newest last. */
  async function members(familyId) {
    const rows = await q(
      `SELECT id, name, email, family_owner_id, last_login_at, created_at FROM users
       WHERE role = 'parent' AND (id = ? OR family_owner_id = ?) ORDER BY (id = ?) DESC, id`,
    ).all(familyId, familyId, familyId);
    return rows.map((r) => ({ id: r.id, name: r.name, email: r.email, role: r.family_owner_id ? 'co-parent' : 'owner', lastLoginAt: r.last_login_at, joinedAt: r.created_at }));
  }

  async function pendingInvites(familyId) {
    const rows = await q('SELECT id, created_at, expires_at FROM family_invites WHERE owner_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY id DESC').all(familyId, nowIso());
    return rows.map((r) => ({ id: r.id, createdAt: r.created_at, expiresAt: r.expires_at }));
  }

  /** The code is shown once, here. Only its hash is kept. */
  async function createInvite(familyId) {
    return atomic(async () => {
      const coCount = (await q('SELECT COUNT(*) AS n FROM users WHERE family_owner_id = ?').get(familyId)).n;
      const pending = (await pendingInvites(familyId)).length;
      if (coCount + pending >= MAX_CO_PARENTS) throw new HttpError(400, 'limit', `A family can have up to ${MAX_CO_PARENTS} co-parents. Remove one or cancel an invite first.`);
      if (pending >= MAX_PENDING_INVITES) throw new HttpError(400, 'limit', 'You already have several invites waiting. Cancel one first.');
      const code = newCode();
      const expires = new Date(clock().getTime() + INVITE_TTL_MS).toISOString();
      const info = await q('INSERT INTO family_invites (owner_id, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?)').run(familyId, sha256(normaliseInvite(code)), nowIso(), expires);
      return { id: Number(info.lastInsertRowid), code, expiresAt: expires };
    });
  }

  async function revokeInvite(familyId, inviteId) {
    const done = await q('DELETE FROM family_invites WHERE id = ? AND owner_id = ? AND used_at IS NULL').run(inviteId, familyId);
    if (!done.changes) throw new HttpError(404, 'not_found', "That invite wasn't found.");
  }

  /**
   * Used while registering, inside the same transaction that creates the account: finds a live invite for this code and spends
   * it. Returns the family's owner id. One wording for every failure, so a wrong guess teaches nothing.
   */
  async function spendInvite(code) {
    const norm = normaliseInvite(code);
    const bad = new HttpError(400, 'invite_invalid', "That invite code isn't valid, or it has expired. Ask for a new one.");
    if (!validInviteShape(norm)) throw bad;
    const row = await q('SELECT * FROM family_invites WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?').get(sha256(norm), nowIso());
    if (!row) throw bad;
    const owner = await getUser(row.owner_id);
    if (!owner || owner.role !== 'parent' || owner.family_owner_id) throw bad;
    const coCount = (await q('SELECT COUNT(*) AS n FROM users WHERE family_owner_id = ?').get(row.owner_id)).n;
    if (coCount >= MAX_CO_PARENTS) throw new HttpError(400, 'invite_invalid', 'That family already has the most co-parents it can have.');
    const won = await q('UPDATE family_invites SET used_at = ? WHERE id = ? AND used_at IS NULL').run(nowIso(), row.id);
    if (!won.changes) throw bad; // someone used it a moment earlier
    return { inviteId: row.id, ownerId: row.owner_id };
  }

  async function markInviteUsedBy(inviteId, userId) {
    await q('UPDATE family_invites SET used_by = ? WHERE id = ?').run(userId, inviteId);
  }

  /**
   * Removes a co-parent's login and everything that is theirs, keeping what belongs to the family: cheers they sent stay with
   * the kids (now from the owner), and their name stops appearing on the ledger.
   */
  async function purgeCoParent(coParentId, ownerId) {
    await q('UPDATE kudos SET parent_id = ? WHERE parent_id = ?').run(ownerId, coParentId);
    await q('UPDATE transactions SET actor_id = NULL WHERE actor_id = ?').run(coParentId);
    await q('UPDATE family_invites SET used_by = NULL WHERE used_by = ?').run(coParentId);
    for (const table of ['notifications', 'sessions', 'totp_secrets', 'recovery_codes', 'login_tickets', 'password_resets', 'email_outbox']) {
      await q(`DELETE FROM ${table} WHERE user_id = ?`).run(coParentId);
    }
    const gone = await q('SELECT email FROM users WHERE id = ?').get(coParentId);
    // Their login-throttle rows carry their email, so they go too (same shapes as deleting a whole account).
    await core.data.forgetAttempts([...(gone?.email ? [{ role: 'parent', who: gone.email }] : []), { exact: `confirm:${coParentId}` }, { exact: `2fa:${coParentId}` }]);
    await q("DELETE FROM users WHERE id = ? AND role = 'parent' AND family_owner_id IS NOT NULL").run(coParentId);
  }

  /** The owner removes a co-parent. */
  async function removeMember(ownerId, memberId) {
    return atomic(async () => {
      const m = await q("SELECT id, name FROM users WHERE id = ? AND family_owner_id = ? AND role = 'parent'").get(memberId, ownerId);
      if (!m) throw new HttpError(404, 'not_found', "That person isn't in your family.");
      await purgeCoParent(m.id, ownerId);
      await notify(ownerId, { icon: '👋', title: `${m.name} was removed from your family`, link: '#/settings', family: true });
      await core.logFamily(ownerId, { icon: '👋', text: `Removed ${m.name} from the family` });
      return { name: m.name };
    });
  }

  /** A co-parent leaves on their own. */
  async function leaveFamily(coParentId) {
    return atomic(async () => {
      const me = await getUser(coParentId);
      if (!me?.family_owner_id) throw new HttpError(403, 'owner_only', "The family's owner can't leave. Delete the account instead, or ask a co-parent to start their own.");
      await purgeCoParent(coParentId, me.family_owner_id);
      await notify(me.family_owner_id, { icon: '👋', title: `${me.name} left your family`, link: '#/settings', family: true });
      await core.logFamily(me.family_owner_id, { icon: '👋', text: `${me.name} left the family` });
    });
  }

  /** Tells the family's parents that someone is about to join (called before the new account exists, so it doesn't tell them about themselves). */
  async function announceCoParent(ownerId, name) {
    await notify(ownerId, { icon: '👪', title: `${name} joined your family`, body: 'They can now help look after your kids.', link: '#/settings', family: true });
    await core.logFamily(ownerId, { icon: '👪', text: `${name} joined the family` });
  }

  return { announceCoParent, familyMembers: members, pendingInvites, createInvite, revokeInvite, spendInvite, markInviteUsedBy, removeMember, leaveFamily, purgeCoParent };
}
