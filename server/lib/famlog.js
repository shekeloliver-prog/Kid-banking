// The family log: a plain record of who changed what. It exists because a family can have more than one parent. When the
// allowance changes or a request is answered, the other parent can look back and see who did it and when. Money moves are
// not repeated here (the activity feed has them, with who did each one).

export const LOG_PAGE = 30;
export const LOG_KEEP_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;

export function createFamilyLog(core) {
  const { q, atomic, nowIso, clock, actor } = core;

  /** Adds a line. Written inside the transaction of whatever it describes, so it only exists if the change does. */
  async function logFamily(familyId, { icon = '📝', text, kidId = null }) {
    const who = actor();
    await q('INSERT INTO family_log (family_id, actor_id, actor_name, icon, text, kid_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      familyId,
      who?.id ?? null,
      who?.name ?? null,
      icon,
      String(text).slice(0, 300),
      kidId,
      nowIso(),
    );
  }

  async function familyLog(familyId, { before = null, limit = LOG_PAGE } = {}) {
    const args = [familyId];
    let where = 'family_id = ?';
    if (before) {
      where += ' AND id < ?';
      args.push(before);
    }
    const rows = await q(`SELECT * FROM family_log WHERE ${where} ORDER BY id DESC LIMIT ?`).all(...args, limit + 1);
    const items = rows.slice(0, limit).map((r) => ({ id: r.id, icon: r.icon, text: r.text, by: r.actor_name, kidId: r.kid_id, createdAt: r.created_at }));
    return { items, nextBefore: rows.length > limit ? items[items.length - 1].id : null };
  }

  let lastCleanup = 0;
  async function cleanupLog() {
    if (Date.now() - lastCleanup < 60 * 60 * 1000) return;
    lastCleanup = Date.now();
    const cutoff = new Date(clock().getTime() - LOG_KEEP_DAYS * DAY_MS).toISOString();
    // Look first (reads never block), and only take the write lock when there is something old to delete. The delete is in a
    // transaction like every other write, so two instances sharing a database wait for each other instead of colliding.
    if (!(await q('SELECT 1 AS x FROM family_log WHERE created_at < ? LIMIT 1').get(cutoff))) return;
    await atomic(() => q('DELETE FROM family_log WHERE created_at < ?').run(cutoff));
  }

  return { logFamily, familyLog, cleanupLog };
}
