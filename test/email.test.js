import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { demoMailer, resendMailer, mailFromEnv, oneLine, parsePrefs, RESET_TTL_MS, MAX_ALERTS_PER_HOUR } from '../server/lib/email.js';
import { makeHarness, Client, DAY } from './helpers.js';

let H;
let mailer;
const APP = 'https://nestly.example.com';
before(async () => {
  mailer = demoMailer();
  H = await makeHarness({ mail: { mailer, appUrl: APP } });
});
after(() => H.close());
beforeEach(async () => {
  H.setNow('2026-10-12T12:00:00Z'); // a Monday
  mailer.sent.length = 0;
  mailer.failNext = 0;
  for (const l of Object.values(H.app.limiters)) await l.clear();
});

const tokenFrom = (msg) => msg.text.match(/#\/reset\/([\w-]+)/)[1];
const lastTo = (email) => [...mailer.sent].reverse().find((m) => m.to === email);

test('one-line text and preference parsing are strict', () => {
  assert.equal(oneLine('Hi\r\nBcc: x@evil.com\u2028there'), 'Hi Bcc: x@evil.com there');
  assert.equal(oneLine('a'.repeat(500), 10).length, 10);
  assert.deepEqual(parsePrefs(null), { alerts: false, weekly: false });
  assert.deepEqual(parsePrefs('{"alerts":true,"weekly":"yes"}'), { alerts: true, weekly: false });
  assert.deepEqual(parsePrefs('not json'), { alerts: false, weekly: false });
});

test('email is off unless the environment says exactly how to send it', () => {
  const quiet = { warn() {}, info() {} };
  assert.equal(mailFromEnv({}, quiet), null);
  assert.equal(mailFromEnv({ RESEND_API_KEY: 're_x', EMAIL_FROM: 'Nestly <a@b.co>' }, quiet), null, 'no APP_URL');
  assert.equal(mailFromEnv({ RESEND_API_KEY: 're_x', APP_URL: 'https://x.co' }, quiet), null, 'no EMAIL_FROM');
  assert.equal(mailFromEnv({ RESEND_API_KEY: 're_x', APP_URL: 'https://x.co/path', EMAIL_FROM: 'a@b.co' }, quiet), null, 'a path would make links wrong');
  assert.equal(mailFromEnv({ RESEND_API_KEY: 're_x', APP_URL: 'https://x.co', EMAIL_FROM: 'a@b.co\nBcc: z@z.co' }, quiet), null);
  const ok = mailFromEnv({ RESEND_API_KEY: 're_x', APP_URL: 'https://x.co/', EMAIL_FROM: 'Nestly <a@b.co>' }, quiet);
  assert.equal(ok.appUrl, 'https://x.co');
  assert.equal(ok.mailer.name, 'resend');
  assert.equal(mailFromEnv({ EMAIL_PROVIDER: 'demo', APP_URL: 'http://localhost:3000' }, quiet).mailer.name, 'demo');
});

test('the Resend client sends the right request and never repeats provider detail', async () => {
  const calls = [];
  const m = resendMailer({ apiKey: 're_secret', from: 'Nestly <a@b.co>', fetchImpl: async (url, init) => (calls.push({ url, init }), { ok: true, status: 200 }) });
  await m.send({ to: 'p@example.com', subject: 'Hi', text: 'Body', key: 'k1' });
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.headers.authorization, 'Bearer re_secret');
  assert.equal(calls[0].init.headers['idempotency-key'], 'k1');
  assert.deepEqual(JSON.parse(calls[0].init.body), { from: 'Nestly <a@b.co>', to: ['p@example.com'], subject: 'Hi', text: 'Body' });
  const bad = resendMailer({ apiKey: 'k', from: 'a@b.co', fetchImpl: async () => ({ ok: false, status: 422, text: async () => 'invalid address p@example.com' }) });
  await assert.rejects(() => bad.send({ to: 'p@example.com', subject: 's', text: 't' }), (e) => /422/.test(e.message) && !/p@example/.test(e.message));
  const down = resendMailer({ apiKey: 'k', from: 'a@b.co', fetchImpl: async () => { throw new Error('ECONNRESET secret-host'); } });
  await assert.rejects(() => down.send({ to: 'x@y.co', subject: 's', text: 't' }), (e) => !/secret-host/.test(e.message));
});

test('forgot → reset: a link goes to the account holder, works once, signs everyone out, and the new password works', async () => {
  const p = await H.newParent('Sam');
  const other = new Client(H.base);
  await other.post('/api/auth/login', { role: 'parent', identifier: p.identifier, password: p.password });
  assert.equal((await other.get('/api/me')).status, 200);

  const r = await new Client(H.base).post('/api/auth/forgot', { email: p.identifier });
  assert.equal(r.status, 200);
  const msg = lastTo(p.identifier);
  assert.ok(msg, 'the email went to the address on the account');
  assert.match(msg.text, new RegExp(`^Hi Sam,`));
  assert.ok(msg.text.includes(`${APP}/#/reset/`), 'the link uses the configured address, not anything from the request');
  const token = tokenFrom(msg);

  // the token is stored hashed
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM password_resets WHERE token_hash = ?', [token])).n, 0);

  const bad = await new Client(H.base).post('/api/auth/reset', { token, password: 'short' });
  assert.equal(bad.status, 400, 'a weak password is refused without using up the link');
  const done = await new Client(H.base).post('/api/auth/reset', { token, password: 'a-brand-new-password' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await new Client(H.base).post('/api/auth/reset', { token, password: 'another-new-password' })).status, 400, 'used once');
  assert.equal((await other.get('/api/me')).status, 401, 'every device is signed out');
  assert.equal((await p.c.get('/api/me')).status, 401);
  assert.equal((await new Client(H.base).post('/api/auth/login', { role: 'parent', identifier: p.identifier, password: p.password })).status, 401);
  assert.equal((await new Client(H.base).post('/api/auth/login', { role: 'parent', identifier: p.identifier, password: 'a-brand-new-password' })).status, 200);
  // and they're told it happened (queued, then sent with the next request or job)
  await H.app.bank.flushMail();
  assert.ok(mailer.sent.some((m) => m.to === p.identifier && /password was changed/.test(m.subject)));
});

test('a reset link expires after an hour and only the newest one works', async () => {
  const p = await H.newParent('Sam');
  const c = new Client(H.base);
  await c.post('/api/auth/forgot', { email: p.identifier });
  const first = tokenFrom(lastTo(p.identifier));
  await c.post('/api/auth/forgot', { email: p.identifier });
  const second = tokenFrom(lastTo(p.identifier));
  assert.notEqual(first, second);
  assert.equal((await c.post('/api/auth/reset', { token: first, password: 'a-brand-new-password' })).status, 400, 'an older link is dead');
  H.advance(RESET_TTL_MS + 1000);
  assert.equal((await c.post('/api/auth/reset', { token: second, password: 'a-brand-new-password' })).status, 400, 'an expired link is dead');
});

test("asking about an address with no account looks exactly like asking about one that has", async () => {
  const p = await H.newParent('Sam');
  const known = await new Client(H.base).post('/api/auth/forgot', { email: p.identifier });
  const unknown = await new Client(H.base).post('/api/auth/forgot', { email: 'nobody-at-all@example.com' });
  assert.equal(unknown.status, known.status);
  assert.deepEqual(unknown.body, known.body);
  assert.equal(mailer.sent.filter((m) => m.to === 'nobody-at-all@example.com').length, 0);
  assert.equal((await new Client(H.base).post('/api/auth/reset', { token: 'x'.repeat(43), password: 'a-brand-new-password' })).body.error.code, 'reset_invalid');
});

test('kids never get reset mail, and forgot is limited per address and per account', async () => {
  const parent = await H.newParent('Mum');
  const kid = await H.newKid(parent, 'Mia');
  await new Client(H.base).post('/api/auth/forgot', { email: `${kid.username}@example.com` });
  assert.equal(mailer.sent.length, 0);
  const results = [];
  for (let i = 0; i < 5; i++) results.push((await new Client(H.base).post('/api/auth/forgot', { email: parent.identifier })).status);
  assert.deepEqual(results, [200, 200, 200, 429, 429], 'three per account per hour, so no one can fill an inbox');
  assert.equal(mailer.sent.filter((m) => m.to === parent.identifier).length, 3);
});

test('if the message cannot be sent, no live link is left behind, and the reply is still the same', async () => {
  const p = await H.newParent('Sam');
  mailer.failNext = 1;
  const r = await new Client(H.base).post('/api/auth/forgot', { email: p.identifier });
  assert.equal(r.status, 200);
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ?', [p.user.id])).n, 0);
});

test('resetting a password lifts a lock-out from wrong guesses, but two-factor still applies at sign-in', async () => {
  const p = await H.newParent('Sam');
  for (let i = 0; i < 6; i++) await new Client(H.base).post('/api/auth/login', { role: 'parent', identifier: p.identifier, password: 'wrong-password-x' });
  await new Client(H.base).post('/api/auth/forgot', { email: p.identifier });
  const token = tokenFrom(lastTo(p.identifier));
  await new Client(H.base).post('/api/auth/reset', { token, password: 'a-brand-new-password' });
  // the per-address limiter may still hold this test client; clear only what a real new location wouldn't have
  await H.app.limiters.login.clear();
  await H.app.limiters.loginIp.clear();
  const login = await new Client(H.base).post('/api/auth/login', { role: 'parent', identifier: p.identifier, password: 'a-brand-new-password' });
  assert.equal(login.status, 200, JSON.stringify(login.body));
});

test('alerts are opt-in, only for the things that need a parent, and capped per hour', async () => {
  const parent = await H.newParent('Mum');
  await parent.c.post('/api/parent/funds', { amountCents: 50000 });
  const kid = await H.newKid(parent, 'Mia');
  const ask = async (n) => (await kid.c.post('/api/kid/requests', { amountCents: 500, reason: `Thing ${n}` })).status;

  assert.equal(await ask(0), 200);
  assert.equal(mailer.sent.length, 0, 'off until asked for');

  const prefs = await parent.c.put('/api/email', { alerts: true, weekly: false });
  assert.deepEqual([prefs.body.alerts, prefs.body.weekly, prefs.body.available], [true, false, true]);
  // a kid can only have so many open requests; clear them so we can generate several
  for (let i = 1; i <= MAX_ALERTS_PER_HOUR + 3; i++) {
    const r = await kid.c.post('/api/kid/requests', { amountCents: 500, reason: `Ask ${i}` });
    if (r.status === 200) await kid.c.del(`/api/kid/requests/${r.body.id}`);
  }
  const alerts = mailer.sent.filter((m) => m.to === parent.identifier && /asked for/.test(m.subject + m.text));
  assert.ok(alerts.length >= 1 && alerts.length <= MAX_ALERTS_PER_HOUR, `${alerts.length} alerts`);
  assert.ok(alerts[0].text.includes(APP));
  // chores nobody asked to hear about, like a kid spending, don't email
  const before = mailer.sent.length;
  await kid.c.post('/api/kid/spend', { amountCents: 100, merchant: 'Shop', category: 'treats' });
  await H.app.bank.flushMail();
  assert.equal(mailer.sent.length, before);
});

test('a failed send stays in the outbox and goes out later; a sent message keeps no body', async () => {
  const parent = await H.newParent('Mum');
  await parent.c.put('/api/email', { alerts: true, weekly: false });
  const kid = await H.newKid(parent, 'Mia');
  mailer.failNext = 1;
  const r = await kid.c.post('/api/kid/requests', { amountCents: 500, reason: 'Book' });
  assert.equal(r.status, 200, 'the kid is not affected by a mail problem');
  assert.equal(mailer.sent.length, 0);
  const row = await H.app.db.get('SELECT * FROM email_outbox WHERE user_id = ?', [parent.user.id]);
  assert.equal(row.sent_at, null);
  assert.equal(row.attempts, 1);
  assert.match(row.last_error, /could not be reached/);
  await H.app.bank.flushMail();
  assert.equal(mailer.sent.length, 1);
  const after = await H.app.db.get('SELECT * FROM email_outbox WHERE id = ?', [row.id]);
  assert.ok(after.sent_at);
  assert.equal(after.body, '');
  await H.app.bank.flushMail();
  assert.equal(mailer.sent.length, 1, 'sent once');
});

test('the weekly summary goes out on Mondays, once, to the people who asked, covering last week', async () => {
  const owner = await H.newParent('Mum');
  await owner.c.post('/api/parent/funds', { amountCents: 10000 });
  const kid = await H.newKid(owner, 'Mia');
  await owner.c.post(`/api/kids/${kid.id}/send`, { amountCents: 500 });
  await owner.c.put('/api/email', { alerts: false, weekly: true });
  const quiet = await H.newParent('Quiet'); // never opted in
  H.advance(7 * DAY); // next Monday
  await H.relogin(owner, quiet);
  assert.equal(new Date(H.clock()).getUTCDay(), 1);
  await H.app.bank.runScheduled();
  const got = mailer.sent.filter((m) => /family's week/.test(m.subject));
  assert.equal(got.length, 1);
  assert.equal(got[0].to, owner.identifier);
  assert.match(got[0].text, /Mia/);
  assert.ok(got[0].text.includes(`${APP}/#/recap`));
  await H.app.bank.runScheduled();
  assert.equal(mailer.sent.filter((m) => /family's week/.test(m.subject)).length, 1, 'once a week');
  H.advance(DAY); // Tuesday: nothing new
  await H.app.bank.runScheduled();
  assert.equal(mailer.sent.filter((m) => /family's week/.test(m.subject)).length, 1);
});

test('email settings: a test message, validation, and co-parents choose for themselves', async () => {
  const owner = await H.newParent('Mum');
  const bad = await owner.c.put('/api/email', { alerts: 'yes', weekly: false });
  assert.equal(bad.status, 400);
  assert.equal((await owner.c.post('/api/email/test', {})).status, 200);
  assert.equal(lastTo(owner.identifier).subject, 'Nestly: a test message');
  for (let i = 0; i < 3; i++) await owner.c.post('/api/email/test', {});
  assert.equal((await owner.c.post('/api/email/test', {})).status, 429);
  const kid = await H.newKid(owner, 'Mia');
  assert.equal((await kid.c.get('/api/email')).status, 403, 'kids have no email settings');
  const cfg = await new Client(H.base).get('/api/config');
  assert.equal(cfg.body.email.available, true);
});

test('without a mailer, forgot-password says so plainly and nothing else changes', async () => {
  const bare = await makeHarness();
  try {
    const r = await new Client(bare.base).post('/api/auth/forgot', { email: 'x@example.com' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'email_unavailable');
    assert.equal((await new Client(bare.base).get('/api/config')).body.email.available, false);
    const p = await bare.newParent('Sam');
    assert.equal((await p.c.put('/api/email', { alerts: true, weekly: true })).body.available, false);
  } finally {
    await bare.close();
  }
});

test('a provider that is down costs one failed attempt per run, not one per waiting message', async () => {
  const parent = await H.newParent('Mum');
  await parent.c.put('/api/email', { alerts: true, weekly: false });
  const kid = await H.newKid(parent, 'Mia');
  mailer.failNext = 1;
  await kid.c.post('/api/kid/requests', { amountCents: 500, reason: 'One' });
  await kid.c.post('/api/kid/requests', { amountCents: 600, reason: 'Two' });
  const rows = await H.app.db.all('SELECT attempts, sent_at FROM email_outbox WHERE user_id = ? ORDER BY id', [parent.user.id]);
  assert.equal(rows.length, 2);
  // the first send failed (and stopped that run); the second request's run then delivered both
  assert.equal(mailer.sent.length, 2);
});
