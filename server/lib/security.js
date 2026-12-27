// Account safety: two-factor sign-in for parents (authenticator-app codes, with one-time recovery codes) and tools
// for parents to see and control their kids' logins.
//
// Two-factor works in two steps. A correct password does not start a session when 2FA is on: it hands back a short-lived
// ticket instead, and only a correct code (or an unused recovery code) swaps the ticket for a session. Wrong guesses are
// counted per ticket (5), per account and per address, BEFORE they are checked, so parallel guessing can't get extra tries.

import { createHmac, createHash, randomBytes, timingSafeEqual, createCipheriv, createDecipheriv } from 'node:crypto';
import { HttpError } from './util.js';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I, so codes can be read aloud and typed
const RECOVERY_COUNT = 8;
export const TICKET_TTL_MS = 5 * 60 * 1000;
export const TICKET_MAX_TRIES = 5;
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

// ───────────────────────── TOTP (RFC 6238) ─────────────────────────

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('Not valid base32.');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The one-time code for a counter value (RFC 4226). */
export function hotp(secret, counter, digits = 6) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(msg).digest();
  const off = mac[19] & 0xf;
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export const stepOf = (ms, period = 30) => Math.floor(ms / 1000 / period);

/**
 * Checks a 6-digit code against this moment and one step either side (clocks drift). Returns the matching step, or null.
 * A step at or before `lastStep` is refused, so a code can't be used twice, even within its validity window.
 */
export function verifyTotp(secret, code, nowMs, lastStep = 0) {
  const given = String(code ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(given)) return null;
  const now = stepOf(nowMs);
  let hit = null;
  for (const step of [now - 1, now, now + 1]) {
    const matches = timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(given));
    if (matches && step > lastStep && (hit === null || step > hit)) hit = step;
  }
  return hit;
}

// ───────────────────────── keeping the secret ─────────────────────────

/**
 * Secrets are encrypted at rest (AES-256-GCM) when the server has a DATA_KEY, so a copy of the database alone isn't
 * enough to generate a parent's codes. Without a key they are stored as-is; the README says so.
 */
export function sealSecret(base32, key) {
  if (!key) return `plain:${base32}`;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(base32, 'utf8'), cipher.final()]);
  return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}

export function openSecret(stored, key) {
  if (stored.startsWith('plain:')) return stored.slice(6);
  if (!key) throw new Error('A two-factor secret is encrypted but this server has no DATA_KEY.');
  const [, , iv, tag, ct] = stored.split(':');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString('utf8');
}

/** DATA_KEY: 32 random bytes, base64 (generate one with `openssl rand -base64 32`). A wrong-looking key stops the server rather than silently storing secrets unencrypted. */
export function dataKeyFromEnv(env) {
  const raw = String(env.DATA_KEY ?? '').trim();
  if (!raw) return null;
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('DATA_KEY must be 32 random bytes encoded as base64 (for example: openssl rand -base64 32).');
  return key;
}

const group = (b32) => b32.replace(/(.{4})/g, '$1 ').trim();
// 16 characters from a 32-letter alphabet = 80 bits. Only a plain SHA-256 of each is kept, which is safe at this strength:
// a copy of the database can't be ground through to recover a code.
const newRecoveryCode = () => {
  const bytes = randomBytes(16);
  const raw = Array.from(bytes, (b) => RECOVERY_ALPHABET[b % 32]).join('');
  return raw.match(/.{4}/g).join('-');
};
const normaliseRecovery = (text) => String(text ?? '').toUpperCase().replace(/[\s-]/g, '');

// ───────────────────────── the service ─────────────────────────

export function createSecurity(core, { dataKey = null } = {}) {
  const { q, atomic, getUser, ownKid, nowIso, clock, notify } = core;
  const nowMs = () => clock().getTime();

  const secretRow = (userId) => q('SELECT * FROM totp_secrets WHERE user_id = ?').get(userId);
  const secretBytes = (row) => base32Decode(openSecret(row.secret, dataKey));

  async function twoFactorEnabled(userId) {
    return (await secretRow(userId))?.enabled === 1;
  }

  async function twoFactorStatus(userId) {
    const row = await secretRow(userId);
    const left = row?.enabled ? (await q('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').get(userId)).n : 0;
    return { enabled: row?.enabled === 1, recoveryLeft: left };
  }

  /** Makes a new secret and waits for the first correct code before turning anything on. */
  async function beginTwoFactorSetup(userId) {
    const user = await getUser(userId);
    if (user?.role !== 'parent') throw new HttpError(403, 'forbidden', 'Two-factor sign-in is for parent accounts.');
    if ((await secretRow(userId))?.enabled) throw new HttpError(409, 'already_on', 'Two-factor sign-in is already on.');
    const b32 = base32Encode(randomBytes(20));
    await q(
      `INSERT INTO totp_secrets (user_id, secret, enabled, last_step, created_at) VALUES (?, ?, 0, 0, ?)
       ON CONFLICT(user_id) DO UPDATE SET secret = excluded.secret, enabled = 0, last_step = 0, created_at = excluded.created_at`,
    ).run(userId, sealSecret(b32, dataKey), nowIso());
    const label = encodeURIComponent(`Nestly:${user.email}`);
    return { secret: group(b32), otpauthUrl: `otpauth://totp/${label}?secret=${b32}&issuer=Nestly&algorithm=SHA1&digits=6&period=30` };
  }

  async function replaceRecoveryCodes(userId) {
    await q('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
    const codes = Array.from({ length: RECOVERY_COUNT }, newRecoveryCode);
    for (const code of codes) await q('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)').run(userId, sha256(normaliseRecovery(code)));
    return codes;
  }

  /** The first correct code turns 2FA on and returns the recovery codes. They are shown once and only their hashes are kept. */
  async function enableTwoFactor(userId, code) {
    return atomic(async () => {
      const row = await secretRow(userId);
      if (!row) throw new HttpError(400, 'not_started', 'Start the setup first.');
      if (row.enabled) throw new HttpError(409, 'already_on', 'Two-factor sign-in is already on.');
      const step = verifyTotp(secretBytes(row), code, nowMs(), 0);
      if (step === null) throw new HttpError(400, 'bad_code', "That code isn't right. Check the code in your app and try again.");
      const done = await q('UPDATE totp_secrets SET enabled = 1, last_step = ? WHERE user_id = ? AND enabled = 0').run(step, userId);
      if (!done.changes) throw new HttpError(409, 'already_on', 'Two-factor sign-in is already on.');
      await notify(userId, { icon: '🔐', title: 'Two-factor sign-in is on', body: 'Logging in now needs a code from your authenticator app.', link: '#/settings' });
      return replaceRecoveryCodes(userId);
    });
  }

  /** A correct authenticator code (once only) or an unused recovery code. */
  async function checkSecondFactor(userId, code) {
    const row = await secretRow(userId);
    if (!row?.enabled) return false;
    const given = String(code ?? '').trim();
    if (/^\d{3}\s?\d{3}$/.test(given)) {
      let secret;
      try {
        secret = secretBytes(row);
      } catch (err) {
        // The secret can't be read (DATA_KEY changed or went missing). A code can't be checked, but a recovery code still works.
        console.error('[security] could not read a two-factor secret:', err.message);
        return false;
      }
      const step = verifyTotp(secret, given, nowMs(), row.last_step);
      if (step === null) return false;
      // A secret stored before DATA_KEY was set is sealed now that there is a key.
      if (dataKey && row.secret.startsWith('plain:')) await q('UPDATE totp_secrets SET secret = ? WHERE user_id = ?').run(sealSecret(base32Encode(secret), dataKey), userId);
      // The step is recorded atomically: of two requests carrying the same code, only one can win it.
      return (await q('UPDATE totp_secrets SET last_step = ? WHERE user_id = ? AND last_step < ?').run(step, userId, step)).changes === 1;
    }
    const norm = normaliseRecovery(given);
    if (!/^[A-Z0-9]{16}$/.test(norm)) return false;
    return (await q('UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL').run(nowIso(), userId, sha256(norm))).changes === 1;
  }

  async function disableTwoFactor(userId) {
    await atomic(async () => {
      await q('DELETE FROM totp_secrets WHERE user_id = ?').run(userId);
      await q('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
      await q('DELETE FROM login_tickets WHERE user_id = ?').run(userId);
      await notify(userId, { icon: '🔓', title: 'Two-factor sign-in is off', body: 'If this wasn’t you, change your password and turn it back on.', link: '#/settings' });
    });
  }

  async function regenerateRecoveryCodes(userId) {
    return atomic(async () => {
      if (!(await secretRow(userId))?.enabled) throw new HttpError(400, 'not_on', 'Two-factor sign-in is not on.');
      return replaceRecoveryCodes(userId);
    });
  }

  // ───── tickets: between "password was right" and "code was right" ─────

  async function issueLoginTicket(userId) {
    const token = randomBytes(32).toString('base64url');
    await atomic(async () => {
      await q('DELETE FROM login_tickets WHERE user_id = ? AND expires_at <= ?').run(userId, nowIso());
      await q('INSERT INTO login_tickets (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, new Date(nowMs() + TICKET_TTL_MS).toISOString());
    });
    return token;
  }

  /** Spends one of the ticket's tries and says whose ticket it is. Null if it's unknown, expired or out of tries. */
  async function spendTicketTry(token) {
    if (typeof token !== 'string' || token.length > 200) return null;
    const hash = sha256(token);
    return atomic(async () => {
      const used = await q('UPDATE login_tickets SET attempts = attempts + 1 WHERE token_hash = ? AND attempts < ? AND expires_at > ?').run(hash, TICKET_MAX_TRIES, nowIso());
      if (!used.changes) return null;
      return (await q('SELECT user_id FROM login_tickets WHERE token_hash = ?').get(hash))?.user_id ?? null;
    });
  }

  async function finishTicket(token) {
    await q('DELETE FROM login_tickets WHERE token_hash = ?').run(sha256(token));
  }

  // ───── watching over kids' logins ─────

  async function kidLogins(parentId) {
    const kids = await q(
      `SELECT u.id, u.name, u.username, u.avatar, u.color, u.last_login_at, u.login_locked,
         (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS devices
       FROM users u WHERE u.parent_id = ? AND u.role = 'kid' ORDER BY u.id`,
    ).all(nowIso(), parentId);
    if (!kids.length) return [];
    const keys = kids.map((k) => `login-acct:kid:${k.username}`);
    const limits = await q(`SELECT key, count, locked_until, updated_at FROM rate_limits WHERE key IN (${keys.map(() => '?').join(',')})`).all(...keys);
    const byKey = new Map(limits.map((r) => [r.key, r]));
    return kids.map((k) => {
      const r = byKey.get(`login-acct:kid:${k.username}`);
      // The login limiter stamps its rows with the real clock, so they are compared with the real clock.
      const recent = r && Date.now() - r.updated_at < 10 * 60 * 1000;
      return {
        id: k.id,
        name: k.name,
        username: k.username,
        avatar: k.avatar,
        color: k.color,
        lastLoginAt: k.last_login_at,
        locked: !!k.login_locked,
        devices: k.devices,
        wrongPins: recent ? r.count : 0,
        lockedOut: !!(r && r.locked_until > Date.now()),
      };
    });
  }

  /** Pauses (or resumes) a kid's ability to sign in. Pausing also signs them out everywhere right now. */
  async function setLoginLocked(parentId, kidId, locked) {
    await atomic(async () => {
      const kid = await ownKid(parentId, kidId);
      await q('UPDATE users SET login_locked = ? WHERE id = ?').run(locked ? 1 : 0, kidId);
      if (locked) await q('DELETE FROM sessions WHERE user_id = ?').run(kidId);
      await core.logFamily(parentId, { icon: locked ? '⏸️' : '▶️', kidId, text: `${locked ? 'Paused' : 'Resumed'} ${kid.name}’s login` });
    });
  }

  async function signKidOut(parentId, kidId) {
    const kid = await ownKid(parentId, kidId);
    await q('DELETE FROM sessions WHERE user_id = ?').run(kidId);
    await core.logFamily(parentId, { icon: '🔒', kidId, text: `Signed ${kid.name} out of every device` });
  }

  return {
    twoFactorEnabled,
    twoFactorStatus,
    beginTwoFactorSetup,
    enableTwoFactor,
    checkSecondFactor,
    disableTwoFactor,
    regenerateRecoveryCodes,
    issueLoginTicket,
    spendTicketTry,
    finishTicket,
    kidLogins,
    setLoginLocked,
    signKidOut,
  };
}
