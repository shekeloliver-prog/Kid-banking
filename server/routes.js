import { timingSafeEqual } from 'node:crypto';
import { HttpError, text, cents, oneOf, password, email, username, id, timezone, ymdDate, AVATARS, ALL_AVATARS, avatarLevel, COLORS, CATEGORIES } from './lib/util.js';
import { CHORE_EMOJI, REPEATS, MIN_REWARD_CENTS, MAX_REWARD_CENTS } from './lib/chores.js';
import { INSIGHT_RANGES, activityCsv } from './lib/insights.js';
import { KUDOS_EMOJI, MAX_RULES } from './lib/family.js';
import { MAX_WEEKS_BACK } from './lib/recap.js';
import { MAX_CO_PARENTS } from './lib/coparents.js';
import { UPCOMING_MAX_DAYS } from './lib/planning.js';
import { XP_RULES } from './lib/progress.js';
import { MIN_CHARGE_CENTS, MAX_CHARGE_CENTS, DAILY_CHARGE_CAP_CENTS, MAX_CARDS } from './lib/payments.js';
import { RawResponse } from './lib/http.js';
import { hashPassword, verifyPassword, burnPasswordCheck, createSession, destroySession, destroyUserSessions, purgeExpiredSessions, listSessions, revokeSession, deviceLabel, AttemptLimiter } from './lib/auth.js';

const KID_PIN_MIN = 6;

// Auth levels: null = public, 'parent' | 'kid' = that role only, 'user' = any signed-in account.
export function registerRoutes(router, { db, bank, limiters, clock, cronSecret, dbScheme }) {
  const get = (path, auth, fn) => router.add('GET', path, { auth }, fn);
  const post = (path, auth, fn) => router.add('POST', path, { auth }, fn);
  const put = (path, auth, fn) => router.add('PUT', path, { auth }, fn);
  const patch = (path, auth, fn) => router.add('PATCH', path, { auth }, fn);
  const del = (path, auth, fn) => router.add('DELETE', path, { auth }, fn);

  const userDto = (u) => ({
    id: u.id,
    role: u.role,
    name: u.name,
    email: u.email ?? null,
    username: u.username ?? null,
    avatar: u.avatar,
    color: u.color,
    timezone: u.timezone,
    // The family's account type, and whether a real-money family still has to add its card.
    plan: u.family_plan ?? u.plan ?? 'practice',
    needsCard: (u.family_plan ?? u.plan) === 'real' && !(u.family_cards > 0),
    // Parents: is this the family's owner, or a co-parent who joined with an invite?
    isOwner: u.role === 'parent' ? !u.family_owner_id : false,
  });

  const note = (v) => text(v, { field: 'Note', max: 140, optional: true });
  const positive = (v, field = 'Amount') => cents(v, { field });

  /** Counts an attempt on several limiters in one transaction, before any slow work (see AttemptLimiter). */
  const reserveAll = (pairs) => AttemptLimiter.reserveMany(db, pairs);

  /** Checks a password the user typed to confirm a sensitive action, with brute-force protection. */
  async function confirmPassword(ctx, plain) {
    const key = `${ctx.user.id}`;
    await limiters.confirm.reserve(key);
    const ok = typeof plain === 'string' && (await verifyPassword(plain, ctx.user.password_hash));
    if (!ok) throw new HttpError(403, 'wrong_password', "That password isn't right.");
    await limiters.confirm.reset(key);
  }

  async function startSession(ctx, user) {
    const { token, expires } = await createSession(db, user.id, clock(), deviceLabel(ctx.req.headers['user-agent']));
    await db.run('UPDATE users SET last_login_at = ? WHERE id = ?', [clock().toISOString(), user.id]);
    ctx.setSession(token, expires);
  }

  const counts = async (user) => {
    const [unread, pending] = await Promise.all([bank.unreadCount(user.id), user.role === 'parent' ? bank.pendingRequestCount(user.family_id) : 0]);
    return { unread, pending };
  };

  // ───────────── health + config ─────────────
  get('/api/health', null, () => ({ ok: true }));

  // Public: lets the sign-up screen know whether real-money accounts can be offered here, and what the limits are.
  get('/api/config', null, () => ({
    email: { available: bank.emailAvailable() },
    payments: bank.paymentsInfo(),
    limits: { minChargeCents: MIN_CHARGE_CENTS, maxChargeCents: MAX_CHARGE_CENTS, dailyCapCents: DAILY_CHARGE_CAP_CENTS, maxCards: MAX_CARDS },
  }));

  // ───────────── self-check ─────────────
  // Runs the same kinds of steps a sign-in does and reports which one fails, so a broken deployment can be
  // diagnosed without log access. Reports only booleans and sanitised error text — never secrets or data.
  const clean = (err) =>
    `${err?.code ?? err?.name ?? 'Error'}: ${String(err?.message ?? err)
      .replace(/\b(?:libsql|https?|wss?|file):\/\/\S+/gi, '<url>')
      .replace(/[A-Za-z0-9_\-.]{36,}/g, '<redacted>')
      .slice(0, 220)}`;
  let lastDiagnose = 0;
  get('/api/diagnose', null, async () => {
    if (Date.now() - lastDiagnose < 3000) throw new HttpError(429, 'slow_down', 'Try again in a few seconds.');
    lastDiagnose = Date.now();
    const out = {
      ok: true,
      node: process.version,
      platform: process.env.VERCEL ? 'vercel' : process.env.RENDER ? 'render' : 'other',
      region: process.env.VERCEL_REGION ?? null,
      database: dbScheme,
      env: { TURSO_DATABASE_URL: !!process.env.TURSO_DATABASE_URL, TURSO_AUTH_TOKEN: !!process.env.TURSO_AUTH_TOKEN, CRON_SECRET: !!process.env.CRON_SECRET },
      steps: [],
    };
    const step = async (name, fn) => {
      const started = Date.now();
      try {
        await fn();
        out.steps.push({ name, ok: true, ms: Date.now() - started });
      } catch (err) {
        out.ok = false;
        out.steps.push({ name, ok: false, ms: Date.now() - started, error: clean(err) });
      }
    };
    await step('database setup', () => db.ensureReady());
    await step('read', () => db.get('SELECT COUNT(*) AS n FROM users'));
    await step('write transaction (rolled back)', async () => {
      const undo = new Error('rollback');
      try {
        await db.atomic(async () => {
          await db.run("INSERT INTO rate_limits (key, count, locked_until, updated_at) VALUES ('diagnose', 0, 0, 0)");
          throw undo;
        });
      } catch (err) {
        if (err !== undo) throw err;
      }
    });
    await step('password hashing', () => hashPassword('diagnostic'));
    return out;
  });

  // ───────────── scheduled jobs ─────────────
  // Hosts without a long-running process (e.g. Vercel) call this on a schedule. It also runs opportunistically
  // while people use the app, so allowances still land on time if the schedule is coarse.
  get('/api/cron/allowances', null, async (ctx) => {
    const header = String(ctx.req.headers.authorization ?? '');
    const expected = `Bearer ${cronSecret ?? ''}`;
    const a = Buffer.from(header);
    const b = Buffer.from(expected);
    if (!cronSecret || a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(401, 'unauthenticated', 'Not allowed.');
    const ran = await bank.runScheduled();
    await purgeExpiredSessions(db, clock());
    return { paid: ran.allowances.length };
  });

  // ───────────── auth ─────────────
  post('/api/auth/register', null, async (ctx) => {
    await limiters.register.reserve(ctx.ip); // every attempt counts toward the hourly cap
    const name = text(ctx.body.name, { field: 'Name', max: 60 });
    const mail = email(ctx.body.email);
    const pw = password(ctx.body.password, { min: 8 });
    // Joining someone's family with an invite code: the account type is the family's, so there's nothing to choose.
    const joining = typeof ctx.body.inviteCode === 'string' && ctx.body.inviteCode.trim() !== '';
    if (joining) await limiters.invite.reserve(ctx.ip);
    // Chosen once, for good: a free practice account (play money) or a real-money account (needs a card).
    const plan = joining ? 'practice' : oneOf(ctx.body.plan ?? 'practice', ['practice', 'real'], { field: 'Account type' });
    if (plan === 'real') {
      if (!bank.paymentsInfo().available) throw new HttpError(400, 'payments_unavailable', "Real-money accounts aren't available here yet because card payments aren't set up.");
      if (ctx.body.agree !== true) throw new HttpError(400, 'invalid', 'Please confirm that you understand how real-money accounts work.');
    }
    const taken = new HttpError(409, 'email_taken', 'An account with that email already exists. Try logging in.');
    if (await db.get('SELECT 1 AS x FROM users WHERE email = ?', [mail])) throw taken;
    const hash = await hashPassword(pw);
    let info;
    try {
      if (joining) {
        // Spending the invite and creating the account are one step: either both happen or neither does.
        info = await db.atomic(async () => {
          const { inviteId, ownerId } = await bank.spendInvite(ctx.body.inviteCode);
          await bank.announceCoParent(ownerId, name);
          const made = await db.run(
            `INSERT INTO users (role, name, email, password_hash, avatar, color, timezone, plan, family_owner_id, created_at)
             VALUES ('parent', ?, ?, ?, '🧑', 'violet', (SELECT timezone FROM users WHERE id = ?), 'practice', ?, ?)`,
            [name, mail, hash, ownerId, ownerId, clock().toISOString()],
          );
          await bank.markInviteUsedBy(inviteId, made.lastInsertRowid);
          return made;
        });
      } else {
        info = await db.run(
          `INSERT INTO users (role, name, email, password_hash, avatar, color, timezone, plan, created_at)
           VALUES ('parent', ?, ?, ?, '🧑', 'violet', ?, ?, ?)`,
          [name, mail, hash, timezone(ctx.body.timezone), plan, clock().toISOString()],
        );
      }
    } catch (err) {
      // Two sign-ups for the same email can both pass the check above while hashing; the UNIQUE index catches the loser.
      if (/UNIQUE/i.test(String(err?.message))) throw taken;
      throw err;
    }
    const user = await bank.getUser(info.lastInsertRowid);
    await startSession(ctx, user);
    return { user: userDto(user), unread: 0 };
  });

  post('/api/auth/login', null, async (ctx) => {
    const role = oneOf(ctx.body.role, ['parent', 'kid'], { field: 'Account type' });
    const identifier = text(ctx.body.identifier, { field: role === 'parent' ? 'Email' : 'Username', max: 254 }).toLowerCase();
    if (typeof ctx.body.password !== 'string' || !ctx.body.password) {
      throw new HttpError(400, 'invalid', role === 'parent' ? 'Enter your password.' : 'Enter your PIN.');
    }
    const key = `${ctx.ip}:${role}:${identifier}`;
    const ipKey = ctx.ip;
    const acctKey = `${role}:${identifier}`;
    // Count the attempt on all three limiters up front, before the slow hash, so parallel guesses can't race past the limit.
    await reserveAll([
      [limiters.login, key],
      [limiters.loginAccount, acctKey],
      [limiters.loginIp, ipKey],
    ]);

    const user = await db.get(
      role === 'parent' ? "SELECT * FROM users WHERE role = 'parent' AND email = ?" : "SELECT * FROM users WHERE role = 'kid' AND username = ?",
      [identifier],
    );
    let ok = false;
    if (user) ok = await verifyPassword(ctx.body.password, user.password_hash);
    else await burnPasswordCheck(ctx.body.password);
    if (!ok) {
      throw new HttpError(401, 'bad_credentials', role === 'parent' ? 'Incorrect email or password.' : 'Incorrect username or PIN.');
    }
    await Promise.all([limiters.login.reset(key), limiters.loginAccount.reset(acctKey), limiters.loginIp.release(ipKey)]);
    // A parent with two-factor sign-in gets a short-lived ticket instead of a session; a correct code completes the login.
    if (role === 'parent' && (await bank.twoFactorEnabled(user.id))) return { needsTwoFactor: true, ticket: await bank.issueLoginTicket(user.id) };
    // The PIN was right, so it's safe to say why a kid can't come in.
    // Checked against a fresh read (the row above is from before the slow password check, and a pause may have started since).
    if (role === 'kid' && (await bank.getUser(user.id)).login_locked) throw new HttpError(403, 'login_locked', 'Your login is paused. Ask your parent.');
    await startSession(ctx, user);
    return { user: userDto(await bank.getUser(user.id)), unread: await bank.unreadCount(user.id) };
  });

  // Second step of a two-factor login. Every try is counted BEFORE it is checked (per address, per ticket, per account).
  post('/api/auth/2fa', null, async (ctx) => {
    const code = ctx.body.code;
    if (typeof code !== 'string' || !code.trim() || code.length > 40) throw new HttpError(400, 'invalid', 'Enter the code from your authenticator app.');
    await limiters.twoFactorIp.reserve(ctx.ip);
    const userId = await bank.spendTicketTry(ctx.body.ticket);
    if (!userId) throw new HttpError(401, 'ticket_expired', 'That sign-in timed out. Please log in again.');
    await limiters.twoFactorUser.reserve(String(userId));
    if (!(await bank.checkSecondFactor(userId, code))) throw new HttpError(401, 'bad_code', "That code isn't right.");
    await Promise.all([bank.finishTicket(ctx.body.ticket), limiters.twoFactorUser.reset(String(userId)), limiters.twoFactorIp.release(ctx.ip)]);
    const user = await bank.getUser(userId);
    await startSession(ctx, user);
    return { user: userDto(user), unread: await bank.unreadCount(userId) };
  });

  // ───────────── forgot / reset password (parents only; kids ask a parent) ─────────────
  post('/api/auth/forgot', null, async (ctx) => {
    if (!bank.emailAvailable()) throw new HttpError(400, 'email_unavailable', "Password reset by email isn't set up here yet. Ask whoever runs this site.");
    const started = Date.now();
    const mail = email(ctx.body.email);
    // Counted for every request, whether or not the address has an account, so the limits tell an attacker nothing.
    await reserveAll([[limiters.forgotIp, ctx.ip], [limiters.forgotAccount, mail]]);
    await bank.startPasswordReset(mail);
    await bank.padMailResponse(started);
    return { ok: true };
  });

  post('/api/auth/reset', null, async (ctx) => {
    await limiters.resetIp.reserve(ctx.ip);
    const pw = password(ctx.body.password, { min: 8, field: 'New password' });
    const userId = await bank.spendPasswordReset(ctx.body.token);
    if (!userId) throw new HttpError(400, 'reset_invalid', 'That reset link has expired or was already used. Ask for a new one.');
    const user = await bank.getUser(userId);
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [await hashPassword(pw), userId]);
    await destroyUserSessions(db, userId, null); // everyone, everywhere
    // They may have been locked out of guessing; a correct reset lifts that, but two-factor still applies when they sign in.
    await Promise.all([limiters.loginAccount.reset(`parent:${String(user.email).toLowerCase()}`), limiters.confirm.reset(String(userId))]);
    await bank.passwordChangedNotice(userId);
    ctx.clearSession();
    return { ok: true };
  });

  // ───────────── email settings ─────────────
  get('/api/email', 'parent', async (ctx) => ({ available: bank.emailAvailable(), email: ctx.user.email, ...(await bank.emailPrefs(ctx.user.id)) }));
  put('/api/email', 'parent', async (ctx) => ({ available: bank.emailAvailable(), email: ctx.user.email, ...(await bank.setEmailPrefs(ctx.user.id, { alerts: ctx.body.alerts, weekly: ctx.body.weekly })) }));
  post('/api/email/test', 'parent', async (ctx) => {
    if (!bank.emailAvailable()) throw new HttpError(400, 'email_unavailable', "Email isn't set up on this site yet.");
    await limiters.emailTest.reserve(String(ctx.user.id));
    const sent = await bank.sendNowEmail(ctx.user.email, 'Nestly: a test message', `Hi ${ctx.user.name}, this is a test from Nestly. If you can read it, email is working.`);
    if (!sent) throw new HttpError(502, 'email_failed', "We couldn't send that. Try again in a bit.");
    return { ok: true };
  });

  post('/api/auth/logout', 'user', async (ctx) => {
    await destroySession(db, ctx.token);
    ctx.clearSession();
    return { ok: true };
  });

  // Public: lets a signed-out visitor's first page load succeed quietly instead of logging a 401.
  get('/api/session', null, async (ctx) => (ctx.user ? { user: userDto(ctx.user), ...(await counts(ctx.user)) } : { user: null }));

  get('/api/me', 'user', async (ctx) => ({ user: userDto(ctx.user), ...(await counts(ctx.user)) }));

  patch('/api/me', 'parent', async (ctx) => {
    const name = text(ctx.body.name, { field: 'Name', max: 60 });
    const tz = timezone(ctx.body.timezone);
    // A co-parent has their own name; the time zone belongs to the family (it decides when a week and a day start), so the owner sets it.
    if (ctx.user.family_owner_id) await db.run('UPDATE users SET name = ? WHERE id = ?', [name, ctx.user.id]);
    else {
      await db.run('UPDATE users SET name = ?, timezone = ? WHERE id = ?', [name, tz, ctx.user.id]);
      await db.run('UPDATE users SET timezone = ? WHERE family_owner_id = ?', [tz, ctx.user.id]); // co-parents show the family's zone
    }
    return { user: userDto(await bank.getUser(ctx.user.id)) };
  });

  // ───────────── the family: who is in it, invites, leaving ─────────────
  get('/api/family', 'parent', async (ctx) => ({
    members: await bank.familyMembers(ctx.familyId),
    invites: ctx.user.family_owner_id ? [] : await bank.pendingInvites(ctx.familyId),
    isOwner: !ctx.user.family_owner_id,
    meId: ctx.user.id,
    maxCoParents: MAX_CO_PARENTS,
  }));
  post('/api/family/invites', 'owner', async (ctx) => bank.createInvite(ctx.familyId));
  del('/api/family/invites/:id', 'owner', async (ctx) => {
    await bank.revokeInvite(ctx.familyId, id(ctx.params.id));
    return { ok: true };
  });
  del('/api/family/members/:id', 'owner', async (ctx) => {
    await confirmPassword(ctx, ctx.body.password);
    return { ok: true, ...(await bank.removeMember(ctx.familyId, id(ctx.params.id))) };
  });
  // A co-parent leaves: their login and what belongs to it go, and the family carries on.
  post('/api/family/leave', 'parent', async (ctx) => {
    if (!ctx.user.family_owner_id) throw new HttpError(403, 'owner_only', "The family's owner can't leave. Delete the account instead.");
    await confirmPassword(ctx, ctx.body.password);
    await bank.leaveFamily(ctx.user.id);
    ctx.clearSession();
    return { ok: true };
  });

  // Permanently deletes the family. Needs the password, and is rate-limited like any other password check.
  del('/api/me', 'owner', async (ctx) => {
    await confirmPassword(ctx, ctx.body.password);
    const { deletedKids } = await bank.deleteAccount(ctx.user.id);
    await bank.forgetCustomer(ctx.user.card_customer_id); // tidy up at the card provider too (best effort)
    ctx.clearSession();
    return { ok: true, deletedKids };
  });

  post('/api/auth/password', 'user', async (ctx) => {
    await confirmPassword(ctx, ctx.body.current);
    const next = password(ctx.body.next, { min: ctx.user.role === 'parent' ? 8 : KID_PIN_MIN, field: ctx.user.role === 'parent' ? 'New password' : 'New PIN' });
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [await hashPassword(next), ctx.user.id]);
    await destroyUserSessions(db, ctx.user.id, ctx.token);
    if (ctx.user.role === 'parent') await bank.passwordChangedNotice(ctx.user.id);
    return { ok: true };
  });

  // ───────────── where I'm signed in ─────────────
  get('/api/auth/sessions', 'user', async (ctx) => ({ items: await listSessions(db, ctx.user.id, ctx.token, clock()) }));
  del('/api/auth/sessions/:id', 'user', async (ctx) => {
    if (!(await revokeSession(db, ctx.user.id, ctx.params.id, ctx.token))) throw new HttpError(404, 'not_found', 'That device was already signed out.');
    return { ok: true };
  });
  post('/api/auth/sessions/revoke-others', 'user', async (ctx) => {
    await destroyUserSessions(db, ctx.user.id, ctx.token);
    return { ok: true };
  });

  // ───────────── parent: account safety ─────────────
  get('/api/security', 'parent', async (ctx) => ({ twoFactor: await bank.twoFactorStatus(ctx.user.id), kids: await bank.kidLogins(ctx.familyId) }));

  post('/api/security/2fa/setup', 'parent', async (ctx) => {
    await confirmPassword(ctx, ctx.body.password);
    return bank.beginTwoFactorSetup(ctx.user.id);
  });
  post('/api/security/2fa/enable', 'parent', async (ctx) => {
    const key = String(ctx.user.id);
    await limiters.twoFactorUser.reserve(key);
    const recoveryCodes = await bank.enableTwoFactor(ctx.user.id, ctx.body.code);
    await limiters.twoFactorUser.reset(key);
    await destroyUserSessions(db, ctx.user.id, ctx.token); // everywhere else has to sign in again, with a code
    return { recoveryCodes };
  });
  /** Password AND a current code (or recovery code): turning protection off or re-issuing recovery codes needs both. */
  const proveItIsYou = async (ctx) => {
    await confirmPassword(ctx, ctx.body.password);
    const key = String(ctx.user.id);
    await limiters.twoFactorUser.reserve(key);
    if (!(await bank.checkSecondFactor(ctx.user.id, ctx.body.code))) throw new HttpError(400, 'bad_code', "That code isn't right.");
    await limiters.twoFactorUser.reset(key);
  };
  post('/api/security/2fa/disable', 'parent', async (ctx) => {
    await proveItIsYou(ctx);
    await bank.disableTwoFactor(ctx.user.id);
    return { ok: true };
  });
  post('/api/security/2fa/recovery', 'parent', async (ctx) => {
    await proveItIsYou(ctx);
    return { recoveryCodes: await bank.regenerateRecoveryCodes(ctx.user.id) };
  });

  post('/api/kids/:id/login-lock', 'parent', async (ctx) => {
    if (typeof ctx.body.locked !== 'boolean') throw new HttpError(400, 'invalid', 'Locked must be true or false.');
    await bank.setLoginLocked(ctx.familyId, id(ctx.params.id), ctx.body.locked);
    return { ok: true };
  });
  post('/api/kids/:id/sign-out', 'parent', async (ctx) => {
    await bank.signKidOut(ctx.familyId, id(ctx.params.id));
    return { ok: true };
  });

  // ───────────── notifications ─────────────
  get('/api/notifications', 'user', (ctx) => bank.listNotifications(ctx.user.id));
  post('/api/notifications/read', 'user', async (ctx) => {
    await bank.markNotificationsRead(ctx.user.id);
    return { ok: true };
  });

  // ───────────── parent: overview, funds ─────────────
  get('/api/parent/overview', 'parent', (ctx) => bank.parentOverview(ctx.familyId));

  post('/api/parent/funds', 'parent', async (ctx) => {
    // Free play money is only for practice accounts: handing it out to a real-money account would be handing out fake dollars as real ones.
    if (ctx.user.family_plan === 'real') throw new HttpError(403, 'use_card', 'Real-money accounts add money with a card. Open Funding and choose "Add money".');
    return { balanceCents: await bank.addFunds(ctx.familyId, positive(ctx.body.amountCents)) };
  });

  // ───────────── parent: cards and card top-ups (real-money accounts) ─────────────
  // Every attempt counts, so a stolen-card "testing" script runs out of tries quickly.
  const cardAttempt = (ctx) => reserveAll([[limiters.cards, String(ctx.familyId)], [limiters.cardsIp, ctx.ip]]);

  get('/api/payments', 'owner', async (ctx) => {
    const [cards, payments] = await Promise.all([bank.listCards(ctx.user.id), bank.paymentHistory(ctx.user.id)]);
    return { cards, payments, ...bank.paymentsInfo() };
  });
  post('/api/payments/card/setup', 'owner', async (ctx) => {
    await cardAttempt(ctx);
    return bank.startCardSetup(ctx.user.id);
  });
  post('/api/payments/card/confirm', 'owner', async (ctx) => ({ card: await bank.confirmCardSetup(ctx.user.id, ctx.body.setupIntentId) }));
  post('/api/payments/card/demo-confirm', 'owner', async (ctx) => {
    await bank.demoCompleteSetup(ctx.user.id, ctx.body.setupIntentId, ctx.body.scenario);
    return { ok: true };
  });
  post('/api/payments/cards/:id/default', 'owner', async (ctx) => {
    await bank.makeDefaultCard(ctx.user.id, id(ctx.params.id));
    return { ok: true };
  });
  del('/api/payments/cards/:id', 'owner', async (ctx) => {
    await bank.removeCard(ctx.user.id, id(ctx.params.id));
    return { ok: true };
  });
  post('/api/payments/charge', 'owner', async (ctx) => {
    await cardAttempt(ctx);
    const cardId = ctx.body.cardId === undefined || ctx.body.cardId === null ? null : id(ctx.body.cardId);
    const payment = await bank.chargeCard(ctx.user.id, { amountCents: ctx.body.amountCents, cardId });
    return { payment, balanceCents: (await bank.getUser(ctx.user.id)).balance_cents };
  });

  // ───────────── parent: kids ─────────────
  post('/api/kids', 'parent', async (ctx) => {
    const name = text(ctx.body.name, { field: 'Name', max: 40 });
    const uname = username(ctx.body.username);
    const pin = password(ctx.body.password, { min: KID_PIN_MIN, field: 'PIN' });
    const avatar = oneOf(ctx.body.avatar ?? AVATARS[0], ALL_AVATARS, { field: 'Avatar' });
    const color = oneOf(ctx.body.color ?? COLORS[0], COLORS, { field: 'Color' });
    const hash = await hashPassword(pin);
    const kidId = await bank.createKid(await bank.getUser(ctx.familyId), { name, username: uname, passwordHash: hash, avatar, color });
    return { id: kidId };
  });

  get('/api/kids/:id', 'parent', (ctx) => bank.kidDetail(ctx.familyId, id(ctx.params.id)));

  patch('/api/kids/:id', 'parent', async (ctx) => {
    await bank.updateKid(ctx.familyId, id(ctx.params.id), {
      name: text(ctx.body.name, { field: 'Name', max: 40 }),
      avatar: oneOf(ctx.body.avatar, ALL_AVATARS, { field: 'Avatar' }),
      color: oneOf(ctx.body.color, COLORS, { field: 'Color' }),
    });
    return { ok: true };
  });

  post('/api/kids/:id/password', 'parent', async (ctx) => {
    const kidId = id(ctx.params.id);
    const kid = await bank.ownKid(ctx.familyId, kidId);
    const pin = password(ctx.body.password, { min: KID_PIN_MIN, field: 'PIN' });
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [await hashPassword(pin), kidId]);
    await destroyUserSessions(db, kidId);
    // A parent resetting the PIN is the recovery path if someone locked the kid out.
    await limiters.loginAccount.reset(`kid:${kid.username}`);
    await bank.logFamily(ctx.familyId, { icon: '🔑', kidId, text: `Reset ${kid.name}’s PIN` });
    return { ok: true };
  });

  del('/api/kids/:id', 'owner', async (ctx) => {
    const kidId = id(ctx.params.id);
    await bank.ownKid(ctx.user.id, kidId);
    await confirmPassword(ctx, ctx.body.password);
    return bank.removeKid(ctx.user.id, kidId);
  });

  put('/api/kids/:id/controls', 'parent', (ctx) => {
    const input = {};
    for (const key of ['frozen', 'weeklyLimitCents', 'maxRequestCents', 'allowance', 'approvalOverCents', 'autosavePct']) if (key in ctx.body) input[key] = ctx.body[key];
    return bank.updateControls(ctx.familyId, id(ctx.params.id), input);
  });

  post('/api/kids/:id/send', 'parent', (ctx) =>
    bank.sendMoney(ctx.familyId, id(ctx.params.id), positive(ctx.body.amountCents), note(ctx.body.note)),
  );

  post('/api/kids/:id/take', 'parent', (ctx) =>
    bank.takeBack(ctx.familyId, id(ctx.params.id), positive(ctx.body.amountCents), note(ctx.body.note)),
  );

  // ───────────── parent: requests + activity ─────────────
  get('/api/requests', 'parent', async (ctx) => ({ items: await bank.requestsForParent(ctx.familyId, { limit: 60 }) }));

  post('/api/requests/:id/approve', 'parent', (ctx) =>
    bank.decideRequest(ctx.familyId, id(ctx.params.id), true, note(ctx.body.note)),
  );
  post('/api/requests/:id/decline', 'parent', (ctx) =>
    bank.decideRequest(ctx.familyId, id(ctx.params.id), false, note(ctx.body.note)),
  );

  const pageParams = (ctx) => ({
    before: ctx.query.get('before') ? id(ctx.query.get('before')) : null,
    limit: Math.min(Math.max(Number(ctx.query.get('limit')) || 30, 1), 100),
  });

  /** Search / direction / look-back from the query string, shared by the parent and kid activity lists. */
  const activityFilters = (ctx) => {
    const search = text(ctx.query.get('q') ?? '', { field: 'Search', max: 40, optional: true });
    const direction = ctx.query.get('dir') || null;
    if (direction && !['in', 'out'].includes(direction)) throw new HttpError(400, 'invalid', 'Pick money in or money out.');
    const days = ctx.query.get('days') ? Number(ctx.query.get('days')) : null;
    if (days !== null && !INSIGHT_RANGES.includes(days)) throw new HttpError(400, 'invalid', 'Pick 7, 30 or 90 days.');
    return { search, direction, days };
  };

  get('/api/activity', 'parent', async (ctx) => {
    const kidParam = ctx.query.get('kid');
    const kidId = kidParam ? id(kidParam) : null;
    if (kidId) await bank.ownKid(ctx.familyId, kidId);
    return bank.familyActivity(ctx.familyId, { kidId, ...pageParams(ctx), ...activityFilters(ctx) });
  });

  // ───────────── parent: chores ─────────────
  const choreInput = (body) => ({
    title: text(body.title, { field: 'Chore', max: 60 }),
    emoji: oneOf(body.emoji ?? CHORE_EMOJI[0], CHORE_EMOJI, { field: 'Emoji' }),
    rewardCents: cents(body.rewardCents, { field: 'Reward', min: MIN_REWARD_CENTS, max: MAX_REWARD_CENTS }),
    repeat: oneOf(body.repeat ?? 'once', REPEATS, { field: 'Repeat' }),
    dueDate: body.dueDate === undefined || body.dueDate === null || body.dueDate === '' ? null : ymdDate(body.dueDate, { field: 'Due date' }),
  });
  get('/api/chores', 'parent', (ctx) => bank.choresForParent(ctx.familyId));
  post('/api/chores', 'parent', async (ctx) => ({
    id: await bank.createChore(ctx.familyId, id(ctx.body.kidId), choreInput(ctx.body)),
  }));
  patch('/api/chores/:id', 'parent', async (ctx) => {
    await bank.updateChore(ctx.familyId, id(ctx.params.id), choreInput(ctx.body));
    return { ok: true };
  });
  del('/api/chores/:id', 'parent', async (ctx) => {
    await bank.archiveChore(ctx.familyId, id(ctx.params.id));
    return { ok: true };
  });
  post('/api/chore-claims/:id/approve', 'parent', (ctx) => bank.decideClaim(ctx.familyId, id(ctx.params.id), true, note(ctx.body.note)));
  post('/api/chore-claims/:id/reject', 'parent', (ctx) => bank.decideClaim(ctx.familyId, id(ctx.params.id), false, note(ctx.body.note)));

  // ───────────── parent: insights + export ─────────────
  get('/api/insights', 'parent', (ctx) => {
    const days = Number(ctx.query.get('days') ?? 30);
    if (!INSIGHT_RANGES.includes(days)) throw new HttpError(400, 'invalid', 'Pick 7, 30 or 90 days.');
    const kidParam = ctx.query.get('kid');
    return bank.insights(ctx.familyId, { days, kidId: kidParam ? id(kidParam) : null });
  });

  get('/api/export.csv', 'parent', async (ctx) => {
    const kidParam = ctx.query.get('kid');
    const kidId = kidParam ? id(kidParam) : null;
    if (kidId) await bank.ownKid(ctx.familyId, kidId);
    const { items } = await bank.familyActivity(ctx.familyId, { kidId, limit: 5000, ...activityFilters(ctx) });
    const stamp = clock().toISOString().slice(0, 10);
    return new RawResponse(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="nestly-activity-${stamp}.csv"` }, activityCsv(items.reverse()));
  });

  get('/api/export.json', 'owner', async (ctx) => {
    const stamp = clock().toISOString().slice(0, 10);
    const data = await bank.exportFamily(ctx.user.id);
    return new RawResponse(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="nestly-data-${stamp}.json"` }, JSON.stringify(data, null, 2));
  });

  // ───────────── recaps ─────────────
  get('/api/recap', 'parent', (ctx) => {
    const weeks = Number(ctx.query.get('weeks') ?? 0);
    if (!Number.isInteger(weeks) || weeks < 0 || weeks > MAX_WEEKS_BACK) throw new HttpError(400, 'invalid', `Pick a week from 0 (this week) to ${MAX_WEEKS_BACK} weeks ago.`);
    return bank.familyRecap(ctx.familyId, weeks);
  });
  get('/api/kid/recap', 'kid', (ctx) => bank.kidRecap(ctx.user.id));
  // Level, XP and this week's quests, plus what earns XP (for the "how do I earn XP?" screen and the avatar picker).
  get('/api/kid/progress', 'kid', async (ctx) => ({ ...(await bank.evaluate(ctx.user.id)).snapshot, xpRules: XP_RULES }));

  // ───────────── parent: cheers + house rules ─────────────
  post('/api/kids/:id/cheers', 'parent', async (ctx) => ({
    id: await bank.sendKudos(ctx.familyId, id(ctx.params.id), {
      emoji: oneOf(ctx.body.emoji ?? KUDOS_EMOJI[0], KUDOS_EMOJI, { field: 'Emoji' }),
      message: text(ctx.body.message, { field: 'Message', max: 120 }),
    }, ctx.user.id),
  }));

  get('/api/rules', 'parent', async (ctx) => ({ rules: (await bank.rulesFor(ctx.familyId)).map((r) => r.text), max: MAX_RULES }));
  put('/api/rules', 'parent', async (ctx) => {
    if (!Array.isArray(ctx.body.rules)) throw new HttpError(400, 'invalid', 'Rules must be a list.');
    const entries = ctx.body.rules.filter((r) => typeof r !== 'string' || r.trim());
    if (entries.length > MAX_RULES) throw new HttpError(400, 'invalid', `You can have up to ${MAX_RULES} house rules.`);
    const rules = entries.map((r) => text(r, { field: 'Rule', max: 90 }));
    return { rules: (await bank.setRules(ctx.familyId, rules)).map((r) => r.text) };
  });

  // ───────────── kid ─────────────
  get('/api/kid/learn', 'kid', (ctx) => bank.lessonsFor(ctx.user.id));
  get('/api/kid/learn/:key', 'kid', (ctx) => bank.lessonDetail(ctx.params.key));
  post('/api/kid/learn/:key', 'kid', (ctx) => bank.submitLesson(ctx.user.id, ctx.params.key, ctx.body.answers));
  post('/api/kid/cheers/:id/thanks', 'kid', (ctx) => bank.thankKudos(ctx.user.id, id(ctx.params.id)));
  patch('/api/kid/profile', 'kid', async (ctx) => {
    const avatar = oneOf(ctx.body.avatar, ALL_AVATARS, { field: 'Avatar' });
    const need = avatarLevel(avatar);
    // Extra avatars are earned: a kid can only pick one their level has unlocked (parents can give any avatar).
    // An avatar a parent already gave them is theirs to keep, so changing just the colour still works.
    if (need > 1 && avatar !== ctx.user.avatar && (await bank.levelOf(ctx.user.id)) < need) throw new HttpError(403, 'locked', `Reach level ${need} to unlock that avatar.`);
    await bank.updateOwnProfile(ctx.user.id, { avatar, color: oneOf(ctx.body.color, COLORS, { field: 'Color' }) });
    return { user: userDto(await bank.getUser(ctx.user.id)) };
  });

  get('/api/kid/chores', 'kid', (ctx) => bank.choresForKid(ctx.user.id));
  post('/api/kid/chores/:id/claim', 'kid', async (ctx) => ({ id: await bank.claimChore(ctx.user.id, id(ctx.params.id)) }));
  del('/api/kid/chore-claims/:id', 'kid', async (ctx) => {
    await bank.cancelClaim(ctx.user.id, id(ctx.params.id));
    return { ok: true };
  });

  get('/api/kid/overview', 'kid', (ctx) => bank.kidOverview(ctx.user.id));
  get('/api/kid/activity', 'kid', (ctx) => bank.kidActivity(ctx.user.id, { ...pageParams(ctx), ...activityFilters(ctx) }));

  post('/api/kid/spend', 'kid', (ctx) =>
    bank.spend(
      ctx.user.id,
      positive(ctx.body.amountCents),
      oneOf(ctx.body.category, CATEGORIES, { field: 'Category' }),
      note(ctx.body.note),
    ),
  );

  post('/api/kid/requests', 'kid', async (ctx) => ({
    id: await bank.createRequest(ctx.user.id, positive(ctx.body.amountCents), text(ctx.body.reason, { field: 'Reason', max: 140 })),
  }));
  del('/api/kid/requests/:id', 'kid', async (ctx) => {
    await bank.cancelRequest(ctx.user.id, id(ctx.params.id));
    return { ok: true };
  });

  const GOAL_EMOJI = ['🎯', '🚲', '🎮', '🧸', '📱', '🎧', '👟', '🎸', '⚽', '🎨', '🚀', '📚', '🎁', '🏕️', '🛹', '🐶', '💝', '🐾', '🌍'];
  post('/api/kid/goals', 'kid', async (ctx) => ({
    id: await bank.createGoal(ctx.user.id, {
      name: text(ctx.body.name, { field: 'Goal name', max: 40 }),
      emoji: oneOf(ctx.body.emoji ?? GOAL_EMOJI[0], GOAL_EMOJI, { field: 'Emoji' }),
      targetCents: cents(ctx.body.targetCents, { field: 'Goal amount', min: 100 }),
      targetDate: ctx.body.targetDate ? ymdDate(ctx.body.targetDate, { field: 'Target date' }) : null,
      kind: oneOf(ctx.body.kind ?? 'save', ['save', 'give'], { field: 'Goal type' }),
    }),
  }));
  post('/api/kid/goals/:id/ask-help', 'kid', (ctx) => bank.askForHelp(ctx.user.id, id(ctx.params.id)));
  patch('/api/kid/goals/:id', 'kid', async (ctx) => bank.setGoalDate(ctx.user.id, id(ctx.params.id), ctx.body.targetDate ? ymdDate(ctx.body.targetDate, { field: 'Target date' }) : null));

  // ───────────── ask-first purchases, the family log, a kid's own insights ─────────────
  post('/api/kid/spend-requests', 'kid', async (ctx) => ({
    id: await bank.createApproval(ctx.user.id, {
      amountCents: positive(ctx.body.amountCents),
      category: oneOf(ctx.body.category, CATEGORIES, { field: 'Category' }),
      note: note(ctx.body.note) || null,
    }),
  }));
  del('/api/kid/spend-requests/:id', 'kid', async (ctx) => {
    await bank.cancelApproval(ctx.user.id, id(ctx.params.id));
    return { ok: true };
  });
  get('/api/spend-approvals', 'parent', (ctx) => bank.approvalsForParent(ctx.familyId));
  post('/api/spend-approvals/:id/approve', 'parent', (ctx) => bank.decideApproval(ctx.familyId, id(ctx.params.id), true, { note: note(ctx.body.note) || null }));
  post('/api/spend-approvals/:id/decline', 'parent', (ctx) => bank.decideApproval(ctx.familyId, id(ctx.params.id), false, { note: note(ctx.body.note) || null }));
  get('/api/log', 'parent', (ctx) => bank.familyLog(ctx.familyId, { before: ctx.query.get('before') ? id(ctx.query.get('before')) : null }));
  get('/api/kid/insights', 'kid', (ctx) => {
    const days = Number(ctx.query.get('days') ?? 30);
    return bank.kidInsights(ctx.user.id, INSIGHT_RANGES.includes(days) ? days : 30);
  });

  // ───────────── looking ahead: calendar, chip-in, job offers ─────────────
  const upcomingDays = (ctx) => {
    const n = Number(ctx.query?.get?.('days') ?? 30);
    return Number.isInteger(n) && n >= 1 && n <= UPCOMING_MAX_DAYS ? n : 30;
  };
  get('/api/upcoming', 'parent', (ctx) => bank.upcomingForParent(ctx.familyId, upcomingDays(ctx)));
  get('/api/kid/upcoming', 'kid', (ctx) => bank.upcomingForKid(ctx.user.id, upcomingDays(ctx)));

  post('/api/kids/:id/goals/:goalId/chip-in', 'parent', async (ctx) =>
    bank.chipIn(ctx.familyId, id(ctx.params.id), id(ctx.params.goalId), positive(ctx.body.amountCents), note(ctx.body.note) || null));

  const offerInput = (body) => ({
    title: text(body.title, { field: 'Job', max: 40 }),
    emoji: oneOf(body.emoji ?? CHORE_EMOJI[0], CHORE_EMOJI, { field: 'Icon' }),
    rewardCents: cents(body.rewardCents, { field: 'Price', min: MIN_REWARD_CENTS, max: MAX_REWARD_CENTS }),
    note: note(body.note) || null,
  });
  get('/api/kid/offers', 'kid', async (ctx) => ({ items: await bank.offersForKid(ctx.user.id, 20) }));
  post('/api/kid/offers', 'kid', async (ctx) => ({ id: await bank.createOffer(ctx.user.id, offerInput(ctx.body)) }));
  del('/api/kid/offers/:id', 'kid', async (ctx) => {
    await bank.cancelOffer(ctx.user.id, id(ctx.params.id));
    return { ok: true };
  });
  get('/api/offers', 'parent', (ctx) => bank.offersForParent(ctx.familyId));
  post('/api/offers/:id/accept', 'parent', async (ctx) =>
    bank.decideOffer(ctx.familyId, id(ctx.params.id), true, {
      rewardCents: ctx.body.rewardCents == null ? null : cents(ctx.body.rewardCents, { field: 'Price', min: MIN_REWARD_CENTS, max: MAX_REWARD_CENTS }),
      dueDate: ctx.body.dueDate ? ymdDate(ctx.body.dueDate, { field: 'Due date' }) : null,
    }));
  post('/api/offers/:id/decline', 'parent', async (ctx) => bank.decideOffer(ctx.familyId, id(ctx.params.id), false, { note: note(ctx.body.note) || null }));
  post('/api/kid/goals/:id/save', 'kid', (ctx) => bank.saveToGoal(ctx.user.id, id(ctx.params.id), positive(ctx.body.amountCents)));
  post('/api/kid/goals/:id/withdraw', 'kid', async (ctx) => {
    await bank.withdrawFromGoal(ctx.user.id, id(ctx.params.id), positive(ctx.body.amountCents));
    return { ok: true };
  });
  post('/api/kid/goals/:id/purchase', 'kid', async (ctx) => {
    await bank.purchaseGoal(ctx.user.id, id(ctx.params.id));
    return { ok: true };
  });
  del('/api/kid/goals/:id', 'kid', async (ctx) => {
    await bank.cancelGoal(ctx.user.id, id(ctx.params.id));
    return { ok: true };
  });
}
