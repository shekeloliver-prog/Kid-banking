// Owning your data: download everything a family has put into Nestly, and delete it all.
// Deletes are written out table by table (children first) so they never depend on the database enforcing
// ON DELETE rules.

const EXPORT_TX_LIMIT = 20_000;

export function createData(core) {
  const { q, atomic, getUser, nowIso } = core;

  const likeEscape = (v) => String(v).replace(/[\\%_]/g, (c) => '\\' + c);

  /**
   * Removes kids and every row that belongs to them (one pass for any number of kids, so closing a whole family stays a
   * short transaction). Includes their login-throttle rows, so a deleted username or email leaves nothing behind.
   * Money handling is the caller's job.
   */
  async function purgeKids(kids) {
    if (!kids.length) return;
    const ids = kids.map((k) => k.id);
    const marks = ids.map(() => '?').join(',');
    await q(`UPDATE transactions SET counterparty_id = NULL WHERE counterparty_id IN (${marks})`).run(...ids);
    for (const [table, column] of [
      ['chore_claims', 'kid_id'],
      ['chore_offers', 'kid_id'],
      ['spend_approvals', 'kid_id'],
      ['family_log', 'kid_id'],
      ['chores', 'kid_id'],
      ['badges', 'kid_id'],
      ['lesson_attempts', 'kid_id'],
      ['kudos', 'kid_id'],
      ['kid_levels', 'kid_id'],
      ['quest_weeks', 'kid_id'],
      ['quest_done', 'kid_id'],
      ['transactions', 'user_id'],
      ['goals', 'kid_id'],
      ['money_requests', 'kid_id'],
      ['notifications', 'user_id'],
      ['sessions', 'user_id'],
      ['kid_controls', 'kid_id'],
    ]) {
      await q(`DELETE FROM ${table} WHERE ${column} IN (${marks})`).run(...ids);
    }
    await forgetAttempts([...ids.map((id) => ({ exact: `confirm:${id}` })), ...kids.map((k) => ({ role: 'kid', who: k.username }))]);
    await q(`DELETE FROM users WHERE id IN (${marks})`).run(...ids);
  }

  /** Clears failed-login counters for these accounts (see the key shapes in app.js and routes.js). */
  async function forgetAttempts(entries) {
    const clauses = [];
    const args = [];
    for (const e of entries) {
      if (e.exact) {
        clauses.push('key = ?');
        args.push(e.exact);
      } else {
        clauses.push('key = ?', "key LIKE ? ESCAPE '\\'");
        args.push(`login-acct:${e.role}:${e.who}`, `login:%:${likeEscape(`${e.role}:${e.who}`)}`);
      }
    }
    await q(`DELETE FROM rate_limits WHERE ${clauses.join(' OR ')}`).run(...args);
  }

  /** Deletes a parent account together with all of its kids and everything they own. */
  async function deleteParent(parentId) {
    return atomic(async () => {
      const parent = await getUser(parentId);
      const kids = await q("SELECT id, username FROM users WHERE parent_id = ? AND role = 'kid'").all(parentId);
      await purgeKids(kids);
      await q('DELETE FROM chore_claims WHERE chore_id IN (SELECT id FROM chores WHERE parent_id = ?)').run(parentId);
      // Co-parents go with the family (their logins only existed to look after it).
      for (const co of await q("SELECT id FROM users WHERE family_owner_id = ? AND role = 'parent'").all(parentId)) await core.coparents.purgeCoParent(co.id, parentId);
      for (const [table, column] of [
        ['family_invites', 'owner_id'],
        ['family_log', 'family_id'],
        ['password_resets', 'user_id'],
        ['email_outbox', 'user_id'],
        ['payments', 'parent_id'], // before payment_methods: payments point at cards
        ['payment_methods', 'parent_id'],
        ['chores', 'parent_id'],
        ['kudos', 'parent_id'],
        ['house_rules', 'parent_id'],
        ['totp_secrets', 'user_id'],
        ['recovery_codes', 'user_id'],
        ['login_tickets', 'user_id'],
        ['transactions', 'user_id'],
        ['notifications', 'user_id'],
        ['sessions', 'user_id'],
      ]) {
        await q(`DELETE FROM ${table} WHERE ${column} = ?`).run(parentId);
      }
      if (parent) await forgetAttempts([{ role: 'parent', who: parent.email }, { exact: `confirm:${parentId}` }, { exact: `2fa:${parentId}` }]);
      await q("DELETE FROM users WHERE id = ? AND role = 'parent'").run(parentId);
      return { deletedKids: kids.length };
    });
  }

  /** Everything the family has, in a readable shape. Never includes passwords, PINs or sign-in tokens. */
  async function exportFamily(parentId) {
    const parent = await getUser(parentId);
    const kidRows = await q("SELECT * FROM users WHERE parent_id = ? AND role = 'kid' ORDER BY id").all(parentId);
    const ids = [parentId, ...kidRows.map((k) => k.id)];
    const marks = ids.map(() => '?').join(',');
    const names = new Map([[parent.id, parent.name], ...kidRows.map((k) => [k.id, k.name])]);

    const [rules, cards, payments, txRows] = await Promise.all([
      q('SELECT text FROM house_rules WHERE parent_id = ? ORDER BY position, id').all(parentId),
      q('SELECT brand, last4, exp_month, exp_year, is_default, created_at FROM payment_methods WHERE parent_id = ? ORDER BY id').all(parentId),
      q('SELECT card_label, amount_cents, status, failure, created_at FROM payments WHERE parent_id = ? ORDER BY id').all(parentId),
      q(`SELECT * FROM transactions WHERE user_id IN (${marks}) ORDER BY id DESC LIMIT ?`).all(...ids, EXPORT_TX_LIMIT + 1),
    ]);
    const truncated = txRows.length > EXPORT_TX_LIMIT;

    const kids = [];
    for (const k of kidRows) {
      const [controls, goals, requests, chores, claims, badges, lessons, cheers, quests, offers, askFirst] = await Promise.all([
        q('SELECT * FROM kid_controls WHERE kid_id = ?').get(k.id),
        q('SELECT * FROM goals WHERE kid_id = ? ORDER BY id').all(k.id),
        q('SELECT * FROM money_requests WHERE kid_id = ? ORDER BY id').all(k.id),
        q('SELECT * FROM chores WHERE kid_id = ? ORDER BY id').all(k.id),
        q('SELECT * FROM chore_claims WHERE kid_id = ? ORDER BY id').all(k.id),
        q('SELECT key, earned_at FROM badges WHERE kid_id = ? ORDER BY earned_at').all(k.id),
        q('SELECT * FROM lesson_attempts WHERE kid_id = ? ORDER BY id').all(k.id),
        q('SELECT * FROM kudos WHERE kid_id = ? ORDER BY id').all(k.id),
        q('SELECT quest_key FROM quest_done WHERE kid_id = ?').all(k.id),
        q('SELECT * FROM chore_offers WHERE kid_id = ? ORDER BY id').all(k.id),
        q('SELECT * FROM spend_approvals WHERE kid_id = ? ORDER BY id').all(k.id),
      ]);
      const snap = await core.progress.snapshot(k.id);
      kids.push({
        name: k.name,
        username: k.username,
        avatar: k.avatar,
        color: k.color,
        createdAt: k.created_at,
        balanceCents: k.balance_cents,
        controls: {
          frozen: !!controls.frozen,
          weeklyLimitCents: controls.weekly_limit_cents,
          maxRequestCents: controls.max_request_cents,
          allowanceCents: controls.allowance_cents,
          allowanceFrequency: controls.allowance_freq,
          allowanceActive: !!controls.allowance_active,
          askFirstOverCents: controls.approval_over_cents ?? null,
          saveFirstPercent: controls.autosave_pct ?? 0,
        },
        goals: goals.map((g) => ({ name: g.name, emoji: g.emoji, kind: g.kind ?? 'save', targetCents: g.target_cents, targetDate: g.target_date, savedCents: g.saved_cents, status: g.status, createdAt: g.created_at, closedAt: g.closed_at })),
        moneyRequests: requests.map((r) => ({ amountCents: r.amount_cents, reason: r.reason, status: r.status, responseNote: r.response_note, createdAt: r.created_at, decidedAt: r.decided_at })),
        chores: chores.map((c) => ({
          title: c.title,
          emoji: c.emoji,
          rewardCents: c.reward_cents,
          repeat: c.repeat,
          dueDate: c.due_date,
          status: c.status,
          createdAt: c.created_at,
          claims: claims.filter((x) => x.chore_id === c.id).map((x) => ({ status: x.status, rewardCents: x.reward_cents, createdAt: x.created_at, decidedAt: x.decided_at })),
        })),
        choreOffers: offers.map((o) => ({ title: o.title, emoji: o.emoji, rewardCents: o.reward_cents, note: o.note, status: o.status, createdAt: o.created_at, decidedAt: o.decided_at })),
        askFirstPurchases: askFirst.map((a) => ({ amountCents: a.amount_cents, category: a.category, note: a.note, status: a.status, responseNote: a.response_note, createdAt: a.created_at, decidedAt: a.decided_at })),
        badges: badges.map((b) => ({ key: b.key, earnedAt: b.earned_at })),
        lessonAttempts: lessons.map((a) => ({ lesson: a.lesson_key, correct: a.correct, total: a.total, passed: !!a.passed, day: a.day })),
        cheers: cheers.map((c) => ({ emoji: c.emoji, message: c.message, sentAt: c.created_at, thankedAt: c.thanked_at })),
        progress: { xp: snap.xp, level: snap.level, levelName: snap.name, questsCompleted: quests.length },
      });
    }

    return {
      app: 'Nestly',
      note: parent.plan === 'real' ? 'Amounts are in US cents.' : 'Practice money only. Amounts are in cents.',
      exportedAt: nowIso(),
      parent: { name: parent.name, email: parent.email, timezone: parent.timezone, createdAt: parent.created_at, balanceCents: parent.balance_cents, plan: parent.plan },
      // Only what is safe to show on a statement. Full card numbers are never stored here.
      cards: cards.map((c) => ({ brand: c.brand, last4: c.last4, expMonth: c.exp_month, expYear: c.exp_year, isDefault: !!c.is_default, addedAt: c.created_at })),
      cardPayments: payments.map((p) => ({ card: p.card_label, amountCents: p.amount_cents, status: p.status, failure: p.failure, at: p.created_at })),
      houseRules: rules.map((r) => r.text),
      kids,
      transactions: txRows.slice(0, EXPORT_TX_LIMIT).map((t) => ({
        account: names.get(t.user_id),
        kind: t.kind,
        amountCents: t.amount_cents,
        counterparty: t.counterparty_name,
        note: t.note,
        category: t.category,
        createdAt: t.created_at,
      })),
      transactionsTruncated: truncated,
    };
  }

  return { purgeKids, deleteParent, exportFamily, forgetAttempts };
}
