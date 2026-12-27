// Email. Three kinds, all plain text:
//   • a password-reset link (sent straight away: it holds a secret, so it never sits in the database),
//   • optional alerts a parent can opt into (a kid asks for money, a chore is done…), and a weekly summary,
//   • a notice that a password was changed.
// Alerts and the summary go through an outbox so nothing is ever sent from inside a database transaction: a row is written
// with the change that caused it, and sent afterwards. A message is only ever sent to the address on the parent's own account.
//
// Providers: Resend (set RESEND_API_KEY, EMAIL_FROM and APP_URL) or a demo one that prints to the server's console (local use).
// With neither, email is simply off and the app says so; nothing else depends on it.

import { createHash, randomBytes } from 'node:crypto';
import { HttpError, money } from './util.js';
import { dateInZone, addDays } from './dates.js';
import { weekStartOf } from './progress.js';

export const RESET_TTL_MS = 60 * 60 * 1000;
export const MAX_ALERTS_PER_HOUR = 6;
export const MAX_SEND_ATTEMPTS = 5;
const SEND_TIMEOUT_MS = 5000;
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** One line, no control characters: safe in a subject and in logs. */
export const oneLine = (s, max = 140) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

export const DEFAULT_PREFS = Object.freeze({ alerts: false, weekly: false });
export function parsePrefs(raw) {
  try {
    const p = JSON.parse(raw ?? '{}');
    return { alerts: p.alerts === true, weekly: p.weekly === true };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

// ───────────────────────────── providers ─────────────────────────────

/** Resend's REST API (no SDK). `Idempotency-Key` makes a retried send harmless. */
export function resendMailer({ apiKey, from, fetchImpl = fetch }) {
  return {
    name: 'resend',
    async send({ to, subject, text, key }) {
      let res;
      try {
        res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
          body: JSON.stringify({ from, to: [to], subject, text }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
      } catch {
        throw new Error('The email service could not be reached.');
      }
      if (!res.ok) throw new Error(`The email service refused the message (${res.status}).`); // never include the body: it can echo addresses
      return true;
    },
  };
}

/** Records messages in memory (tests) and, if `log`, prints them (local demo). */
export function demoMailer({ log = null } = {}) {
  const sent = [];
  return {
    name: 'demo',
    sent,
    failNext: 0,
    async send(message) {
      if (this.failNext > 0) {
        this.failNext--;
        throw new Error('The email service could not be reached.');
      }
      sent.push({ ...message });
      if (log) log.info(`[email demo] to ${message.to}: ${message.subject}\n${message.text}`);
      return true;
    },
  };
}

/** Reads the environment. Returns `{ mailer, appUrl }`, or null when email is off. */
export function mailFromEnv(env = process.env, log = console) {
  const provider = String(env.EMAIL_PROVIDER ?? '').trim().toLowerCase();
  const apiKey = String(env.RESEND_API_KEY ?? '').trim();
  const rawUrl = String(env.APP_URL ?? '').trim().replace(/\/+$/, '');
  if (!apiKey && provider !== 'demo') return null;
  let appUrl;
  try {
    const u = new URL(rawUrl);
    if (!/^https?:$/.test(u.protocol) || u.search || u.hash || u.pathname !== '/') throw new Error('shape');
    appUrl = u.origin;
  } catch {
    log.warn('[email] Email is off: APP_URL must be your site\'s address, like https://nestly.example.com (it goes in password-reset links, so it is never guessed from a request).');
    return null;
  }
  if (provider === 'demo') return { mailer: demoMailer({ log }), appUrl };
  const from = String(env.EMAIL_FROM ?? '').trim();
  if (!from || /[\r\n]/.test(from)) {
    log.warn('[email] Email is off: set EMAIL_FROM to the address you send from, like Nestly <hello@yourdomain.com>.');
    return null;
  }
  return { mailer: resendMailer({ apiKey, from }), appUrl };
}

// ───────────────────────────── the service ─────────────────────────────

export function createMail(core, { mailer = null, appUrl = null } = {}) {
  const { q, atomic, getUser, nowIso, clock } = core;
  const available = () => !!(mailer && appUrl);
  /** Something was queued by this process since the last flush: the request that did it sends it before replying. */
  let dirty = false;
  const takeDirty = () => {
    const was = dirty;
    dirty = false;
    return was;
  };
  /** Replies to "forgot password" take about as long whether or not the account exists, so the answer doesn't give it away. */
  const minResponseMs = mailer?.name === 'resend' ? 1200 : 0;
  async function padResponse(startedAt) {
    const wait = minResponseMs - (Date.now() - startedAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }

  const appName = 'Nestly';
  const footer = `\n\n—\n${appName}. You get this because it's the address on your ${appName} account. Change what we send in the app under Settings → Email.`;

  async function prefsOf(userId) {
    const row = await q('SELECT email_prefs FROM users WHERE id = ?').get(userId);
    return parsePrefs(row?.email_prefs);
  }

  async function setPrefs(userId, { alerts, weekly }) {
    if (typeof alerts !== 'boolean' || typeof weekly !== 'boolean') throw new HttpError(400, 'invalid', 'Choose on or off for each one.');
    await q('UPDATE users SET email_prefs = ? WHERE id = ?').run(JSON.stringify({ alerts, weekly }), userId);
    return { alerts, weekly };
  }

  /** Queues a message. Part of the caller's transaction, so it only exists if the change did. */
  async function queue(userId, kind, subject, body) {
    const u = await q("SELECT email, role FROM users WHERE id = ?").get(userId);
    if (!available() || !u?.email || u.role !== 'parent') return false;
    await q('INSERT INTO email_outbox (user_id, to_email, kind, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(userId, u.email, kind, oneLine(subject), body, nowIso());
    dirty = true;
    return true;
  }

  /** An alert for a parent who asked for them; capped per hour so a busy household doesn't fill an inbox. */
  async function alert(userId, { title, body }) {
    if (!available()) return;
    const u = await q('SELECT email, role, email_prefs FROM users WHERE id = ?').get(userId);
    if (!u?.email || u.role !== 'parent' || !parsePrefs(u.email_prefs).alerts) return;
    const since = new Date(clock().getTime() - 60 * 60 * 1000).toISOString();
    const recent = (await q("SELECT COUNT(*) AS n FROM email_outbox WHERE user_id = ? AND kind = 'alert' AND created_at > ?").get(userId, since)).n;
    if (recent >= MAX_ALERTS_PER_HOUR) return;
    await queue(userId, 'alert', `${appName}: ${title}`, `${oneLine(title, 200)}${body ? `\n${oneLine(body, 300)}` : ''}\n\nOpen ${appUrl} to take a look.${footer}`);
  }

  /**
   * Sends what is waiting. Safe to run from several places at once: each message is claimed before it is sent. The first failure
   * ends the run (the provider is probably down, and a request shouldn't wait on it again and again); the next run retries.
   */
  async function flush({ max = 8 } = {}) {
    if (!available()) return { sent: 0, failed: 0 };
    const rows = await q('SELECT id, to_email, subject, body, attempts FROM email_outbox WHERE sent_at IS NULL AND attempts < ? ORDER BY id LIMIT ?').all(MAX_SEND_ATTEMPTS, max);
    let sent = 0;
    let failed = 0;
    for (const m of rows) {
      const claimed = await atomic(() => q('UPDATE email_outbox SET attempts = attempts + 1 WHERE id = ? AND sent_at IS NULL AND attempts = ?').run(m.id, m.attempts));
      if (!claimed.changes) continue; // another process has it
      try {
        await mailer.send({ to: m.to_email, subject: m.subject, text: m.body, key: `nestly-outbox-${m.id}` });
        await atomic(() => q("UPDATE email_outbox SET sent_at = ?, body = '', last_error = NULL WHERE id = ?").run(nowIso(), m.id));
        sent++;
      } catch (err) {
        await atomic(() => q('UPDATE email_outbox SET last_error = ? WHERE id = ?').run(oneLine(err?.message, 200), m.id));
        failed++;
        break;
      }
    }
    return { sent, failed };
  }

  /** Sent straight away, never stored. Returns whether it went. */
  async function sendNow(to, subject, text) {
    if (!available()) return false;
    try {
      await mailer.send({ to, subject: oneLine(subject), text: text + footer });
      return true;
    } catch (err) {
      core.log?.warn?.(`[email] ${oneLine(err?.message, 200)}`);
      return false;
    }
  }

  // ── password reset ──
  async function startReset(email) {
    const u = await q("SELECT id, name, email FROM users WHERE email = ? AND role = 'parent'").get(email);
    if (!u) return false;
    const token = randomBytes(32).toString('base64url');
    const created = clock();
    await atomic(async () => {
      await q('DELETE FROM password_resets WHERE user_id = ?').run(u.id); // only the newest link works
      await q('INSERT INTO password_resets (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(sha256(token), u.id, created.toISOString(), new Date(created.getTime() + RESET_TTL_MS).toISOString());
    });
    const ok = await sendNow(
      u.email,
      `${appName}: reset your password`,
      `Hi ${oneLine(u.name, 60)},\n\nSomeone asked to reset the password for your ${appName} account. If that was you, open this link within an hour:\n\n${appUrl}/#/reset/${token}\n\nIf it wasn't you, ignore this message: your password has not changed.`,
    );
    if (!ok) await q('DELETE FROM password_resets WHERE user_id = ?').run(u.id);
    return ok;
  }

  /** Spends a reset token. Returns the user id, or null for any problem (unknown, used or expired look the same). */
  async function spendReset(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const hash = sha256(token);
    const row = await q('SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ?').get(hash, nowIso());
    if (!row) return null;
    const gone = await q('DELETE FROM password_resets WHERE token_hash = ?').run(hash);
    return gone.changes ? row.user_id : null;
  }

  async function passwordChangedNotice(userId) {
    await queue(userId, 'security', `${appName}: your password was changed`, `Your ${appName} password was just changed, and you were signed out everywhere.\n\nIf this was you, there's nothing to do. If it wasn't, reset your password again right away.${footer}`);
  }

  // ── the weekly summary ──
  const lines = (r) => [
    ...r.kids.map((k) => `• ${k.name}: ${k.week.choresDone} chore${k.week.choresDone === 1 ? '' : 's'}, saved ${money(k.week.savedCents)}, spent ${money(k.week.spentCents)}${k.week.lessonsPassed ? `, ${k.week.lessonsPassed} lesson${k.week.lessonsPassed === 1 ? '' : 's'} passed` : ''}`),
    ...(r.highlights.length ? ['', 'Highlights', ...r.highlights.map((h) => `• ${h}`)] : []),
  ];

  /** On Mondays (family time), once per week per parent who asked for it, covering last week. */
  async function sendDigests() {
    if (!available()) return { queued: 0 };
    let queued = 0;
    const parents = await q("SELECT id, name, email, email_prefs, last_digest_week, COALESCE(family_owner_id, id) AS family_id FROM users WHERE role = 'parent' AND email IS NOT NULL AND email_prefs IS NOT NULL").all();
    for (const p of parents) {
      if (!parsePrefs(p.email_prefs).weekly) continue;
      const owner = await getUser(p.family_id);
      if (!owner) continue;
      const today = dateInZone(clock(), owner.timezone);
      const thisWeek = weekStartOf(today);
      if (today !== thisWeek || p.last_digest_week === thisWeek) continue; // only on a Monday, once (a daily job always lands inside a local Monday)
      const recap = await core.recap.familyRecap(p.family_id, 1);
      if (!recap.kids.length) continue;
      await atomic(async () => {
        const won = await q('UPDATE users SET last_digest_week = ? WHERE id = ? AND (last_digest_week IS NULL OR last_digest_week <> ?)').run(thisWeek, p.id, thisWeek);
        if (!won.changes) return;
        const t = recap.totals;
        const body = [
          `Hi ${oneLine(p.name, 60)}, here's last week with your family.`,
          '',
          `Chores done: ${t.choresDone}   Earned: ${money(t.earnedCents)}   Saved: ${money(t.savedCents)}   Spent: ${money(t.spentCents)}`,
          '',
          ...lines(recap),
          `\nSee the full recap: ${appUrl}/#/recap${footer}`,
        ].join('\n');
        if (await queue(p.id, 'digest', `${appName}: your family's week`, body)) queued++;
      });
    }
    return { queued };
  }

  /** Housekeeping for the daily job. */
  let lastCleanup = 0;
  async function cleanup() {
    if (Date.now() - lastCleanup < 60 * 60 * 1000) return;
    lastCleanup = Date.now();
    const day = (n) => new Date(clock().getTime() - n * 24 * 60 * 60 * 1000).toISOString();
    await atomic(async () => {
      await q('DELETE FROM password_resets WHERE expires_at < ?').run(nowIso());
      await q('DELETE FROM email_outbox WHERE (sent_at IS NOT NULL AND sent_at < ?) OR (sent_at IS NULL AND created_at < ?)').run(day(7), day(2));
    });
  }

  return { available, takeDirty, padResponse, prefsOf, setPrefs, alert, flush, sendNow, startReset, spendReset, passwordChangedNotice, sendDigests, cleanup, queue, appUrl, name: mailer?.name ?? null };
}
