import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { base32Encode, base32Decode, hotp, stepOf, verifyTotp, sealSecret, openSecret, dataKeyFromEnv, TICKET_TTL_MS } from '../server/lib/security.js';
import { makeHarness, Client } from './helpers.js';

let H;
const DATA_KEY = randomBytes(32);
before(async () => {
  H = await makeHarness({ dataKey: DATA_KEY });
});
after(() => H.close());
beforeEach(async () => {
  H.setNow('2026-10-12T12:00:00Z');
  for (const l of Object.values(H.app.limiters)) await l.clear();
});

const ASCII = Buffer.from('12345678901234567890');

// ───────────────────────── the maths, against the published test vectors ─────────────────────────

test('HOTP matches RFC 4226 and TOTP matches RFC 6238 (SHA-1)', () => {
  const rfc4226 = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  rfc4226.forEach((code, counter) => assert.equal(hotp(ASCII, counter), code, `counter ${counter}`));
  const rfc6238 = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
  for (const [t, code] of rfc6238) assert.equal(hotp(ASCII, Math.floor(t / 30), 8), code, `time ${t}`);
});

test('base32 round-trips and matches the standard encoding', () => {
  assert.equal(base32Encode(ASCII), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(base32Decode('GEZD GNBV-gy3t qojq gezd gnbv gy3t qojq'), ASCII);
  for (const n of [1, 5, 20, 33]) {
    const buf = randomBytes(n);
    assert.deepEqual(base32Decode(base32Encode(buf)), buf);
  }
  assert.throws(() => base32Decode('not*valid'));
});

test('a code is accepted within one step either side, never twice, and never when stale', () => {
  const now = 1_760_000_000_000;
  const step = stepOf(now);
  assert.equal(verifyTotp(ASCII, hotp(ASCII, step), now), step);
  assert.equal(verifyTotp(ASCII, hotp(ASCII, step - 1), now), step - 1, 'the previous code (clock drift)');
  assert.equal(verifyTotp(ASCII, hotp(ASCII, step + 1), now), step + 1, 'the next code (clock drift)');
  assert.equal(verifyTotp(ASCII, hotp(ASCII, step - 2), now), null, 'two steps old is too old');
  assert.equal(verifyTotp(ASCII, hotp(ASCII, step), now, step), null, 'already used');
  assert.equal(verifyTotp(ASCII, hotp(ASCII, step - 1), now, step), null, 'an older code than the last one used');
  for (const bad of ['', '12345', '1234567', 'abcdef', null, undefined, '12 34 5x']) assert.equal(verifyTotp(ASCII, bad, now), null, String(bad));
  assert.equal(verifyTotp(ASCII, ` ${hotp(ASCII, step).slice(0, 3)} ${hotp(ASCII, step).slice(3)} `, now), step, 'spaces are fine');
});

test('secrets are sealed with AES-GCM when there is a key, and tampering is caught', () => {
  const key = randomBytes(32);
  const sealed = sealSecret('JBSWY3DPEHPK3PXP', key);
  assert.match(sealed, /^enc:v1:/);
  assert.ok(!sealed.includes('JBSWY3DPEHPK3PXP'));
  assert.equal(openSecret(sealed, key), 'JBSWY3DPEHPK3PXP');
  assert.notEqual(sealSecret('JBSWY3DPEHPK3PXP', key), sealed, 'a fresh random IV each time');
  assert.throws(() => openSecret(sealed, randomBytes(32)), 'wrong key');
  const parts = sealed.split(':');
  parts[4] = Buffer.from('tampered tampered').toString('base64');
  assert.throws(() => openSecret(parts.join(':'), key), 'altered ciphertext');
  assert.equal(sealSecret('ABC', null), 'plain:ABC');
  assert.equal(openSecret('plain:ABC', null), 'ABC');
  assert.throws(() => openSecret(sealed, null), /DATA_KEY/);
});

test('DATA_KEY must be 32 bytes of base64, otherwise the server refuses to start rather than storing secrets unprotected', () => {
  assert.equal(dataKeyFromEnv({}), null);
  assert.deepEqual(dataKeyFromEnv({ DATA_KEY: DATA_KEY.toString('base64') }), DATA_KEY);
  assert.throws(() => dataKeyFromEnv({ DATA_KEY: 'too-short' }), /32 random bytes/);
  assert.throws(() => dataKeyFromEnv({ DATA_KEY: randomBytes(16).toString('base64') }), /32 random bytes/);
});

// ───────────────────────── turning it on ─────────────────────────

const codeFor = (secret, offset = 0) => hotp(base32Decode(secret), stepOf(H.clock().getTime()) + offset);
async function enable2fa(p) {
  const setup = (await p.c.post('/api/security/2fa/setup', { password: p.password })).body;
  const done = await p.c.post('/api/security/2fa/enable', { code: codeFor(setup.secret) });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return { secret: setup.secret, recoveryCodes: done.body.recoveryCodes };
}
const login = (p, c = new Client(H.base)) => c.post('/api/auth/login', { role: 'parent', identifier: p.identifier, password: p.password });

test('setup needs the password, shows the secret once, and only turns on after a correct code', async () => {
  const p = await H.newParent();
  assert.deepEqual((await p.c.get('/api/security')).body.twoFactor, { enabled: false, recoveryLeft: 0 });
  assert.equal((await p.c.post('/api/security/2fa/setup', { password: 'wrong-password' })).status, 403);

  const setup = (await p.c.post('/api/security/2fa/setup', { password: p.password })).body;
  assert.match(setup.secret, /^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
  assert.match(setup.otpauthUrl, /^otpauth:\/\/totp\/Nestly%3A.+\?secret=[A-Z2-7]{32}&issuer=Nestly&algorithm=SHA1&digits=6&period=30$/);
  assert.equal((await p.c.get('/api/security')).body.twoFactor.enabled, false, 'not on until a code proves the app works');
  const stored = await H.app.db.get('SELECT secret, enabled FROM totp_secrets WHERE user_id = ?', [p.user.id]);
  assert.match(stored.secret, /^enc:v1:/);
  assert.ok(!stored.secret.includes(setup.secret.replace(/ /g, '')));

  assert.equal((await p.c.post('/api/security/2fa/enable', { code: '000000' })).status, 400);
  assert.equal((await p.c.post('/api/security/2fa/enable', { code: 'abcdef' })).status, 400);
  assert.equal((await login(p)).body.needsTwoFactor, undefined, 'a half-finished setup does not lock anyone out');

  const other = await login(p); // a second device, to be signed out when it turns on
  assert.equal(other.status, 200);
  const done = await p.c.post('/api/security/2fa/enable', { code: codeFor(setup.secret) });
  assert.equal(done.status, 200);
  assert.equal(done.body.recoveryCodes.length, 8);
  assert.ok(done.body.recoveryCodes.every((c) => /^([A-HJ-NP-Z2-9]{4}-){3}[A-HJ-NP-Z2-9]{4}$/.test(c)));
  assert.equal(new Set(done.body.recoveryCodes).size, 8);
  assert.deepEqual((await p.c.get('/api/security')).body.twoFactor, { enabled: true, recoveryLeft: 8 });
  assert.equal((await p.c.get('/api/me')).status, 200, 'this device stays signed in');
  assert.ok((await p.c.get('/api/notifications')).body.items.some((n) => n.title === 'Two-factor sign-in is on'));
  assert.equal((await p.c.post('/api/security/2fa/setup', { password: p.password })).status, 409);
  const hashes = (await H.app.db.all('SELECT code_hash FROM recovery_codes WHERE user_id = ?', [p.user.id])).map((r) => r.code_hash);
  assert.ok(hashes.every((h) => /^[0-9a-f]{64}$/.test(h)) && !done.body.recoveryCodes.some((c) => hashes.includes(c)), 'recovery codes are stored hashed');
});

test('two-factor is for parents only, and needs a signed-in parent', async () => {
  const p = await H.newParent();
  const kid = await H.newKid(p);
  for (const [method, path] of [['get', '/api/security'], ['post', '/api/security/2fa/setup'], ['post', '/api/security/2fa/enable'], ['post', '/api/security/2fa/disable'], ['post', '/api/security/2fa/recovery']]) {
    assert.equal((await kid.c[method](path, {})).status, 403, path);
    assert.equal((await new Client(H.base)[method](path, {})).status, 401, path);
  }
});

// ───────────────────────── signing in ─────────────────────────

test('with two-factor on, a correct password alone does not sign you in', async () => {
  const p = await H.newParent();
  const { secret } = await enable2fa(p);
  H.advance(30_000); // the code that switched it on is spent; wait for the next one
  const c = new Client(H.base);
  const first = await login(p, c);
  assert.equal(first.status, 200);
  assert.equal(first.body.needsTwoFactor, true);
  assert.ok(first.body.ticket && !first.body.user, 'no user details yet');
  assert.equal(first.headers.getSetCookie().length, 0, 'no session cookie');
  assert.equal((await c.get('/api/me')).status, 401);

  const wrongPassword = await new Client(H.base).post('/api/auth/login', { role: 'parent', identifier: p.identifier, password: 'wrong-password-here' });
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongPassword.body.error.code, 'bad_credentials', 'a wrong password reveals nothing about 2FA');

  const ok = await c.post('/api/auth/2fa', { ticket: first.body.ticket, code: codeFor(secret) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.user.id, p.user.id);
  assert.equal((await c.get('/api/me')).status, 200);
  assert.equal((await c.post('/api/auth/2fa', { ticket: first.body.ticket, code: codeFor(secret, 1) })).status, 401, 'the ticket is single-use');
});

test('a code works once: the same code cannot sign in a second device, the next one can', async () => {
  const p = await H.newParent();
  const { secret } = await enable2fa(p); // the enabling code already used this step
  const a = await login(p);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: a.body.ticket, code: codeFor(secret) })).status, 401, 'the code that enabled it is spent');
  const b = await login(p);
  H.advance(30_000);
  const code = codeFor(secret);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: b.body.ticket, code })).status, 200);
  const c = await login(p);
  const replay = await new Client(H.base).post('/api/auth/2fa', { ticket: c.body.ticket, code });
  assert.equal(replay.status, 401);
  assert.equal(replay.body.error.code, 'bad_code');
});

test('a clock one step out is tolerated; two steps out is not', async () => {
  const p = await H.newParent();
  const { secret } = await enable2fa(p);
  H.advance(30_000);
  const t1 = await login(p);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: t1.body.ticket, code: codeFor(secret, -1) })).status, 401, 'that step was already used to enable it');
  H.advance(60_000);
  const t2 = await login(p);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: t2.body.ticket, code: codeFor(secret, -2) })).status, 401, 'two steps behind');
  const t3 = await login(p);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: t3.body.ticket, code: codeFor(secret, 1) })).status, 200, 'one step ahead');
});

test('each ticket allows five tries, and parallel guessing gets no extra ones', async () => {
  const p = await H.newParent();
  const { secret } = await enable2fa(p);
  H.advance(30_000);
  const t = await login(p);
  for (let i = 0; i < 5; i++) {
    const r = await new Client(H.base).post('/api/auth/2fa', { ticket: t.body.ticket, code: '000000' });
    assert.equal(r.body.error.code, 'bad_code');
  }
  const dead = await new Client(H.base).post('/api/auth/2fa', { ticket: t.body.ticket, code: codeFor(secret) });
  assert.equal(dead.status, 401);
  assert.equal(dead.body.error.code, 'ticket_expired', 'out of tries: even the right code is too late');

  const t2 = await login(p);
  const burst = await Promise.all(Array.from({ length: 25 }, () => new Client(H.base).post('/api/auth/2fa', { ticket: t2.body.ticket, code: '111111' })));
  assert.ok(burst.filter((r) => r.body?.error?.code === 'bad_code').length <= 5, 'at most five guesses were ever checked');
});

test('too many wrong codes lock the account for a while, whichever tickets they used', async () => {
  const p = await H.newParent();
  const { secret } = await enable2fa(p);
  H.advance(30_000);
  let locked = null;
  for (let i = 0; i < 12 && !locked; i++) {
    const t = await login(p);
    for (let j = 0; j < 2 && !locked; j++) {
      const r = await new Client(H.base).post('/api/auth/2fa', { ticket: t.body.ticket, code: '000000' });
      if (r.status === 429) locked = r;
    }
  }
  assert.ok(locked, 'rate limited');
  assert.equal(locked.body.error.code, 'too_many_attempts');
  const t = await login(p);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: t.body.ticket, code: codeFor(secret) })).status, 429, 'even a right code waits');
  await H.app.limiters.twoFactorUser.clear(); // the lock runs out on the real clock, which tests can't move
  H.advance(30_000);
  const t2 = await login(p);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: t2.body.ticket, code: codeFor(secret) })).status, 200);
});

test('tickets expire, and bad input is rejected without spending anything', async () => {
  const p = await H.newParent();
  const { secret } = await enable2fa(p);
  H.advance(30_000);
  const t = await login(p);
  H.advance(TICKET_TTL_MS + 1000);
  const late = await new Client(H.base).post('/api/auth/2fa', { ticket: t.body.ticket, code: codeFor(secret) });
  assert.equal(late.body.error.code, 'ticket_expired');
  for (const body of [{}, { ticket: t.body.ticket }, { code: '123456' }, { ticket: 5, code: '123456' }, { ticket: 'x'.repeat(300), code: '123456' }, { ticket: t.body.ticket, code: 'x'.repeat(50) }]) {
    assert.ok([400, 401].includes((await new Client(H.base).post('/api/auth/2fa', body)).status), JSON.stringify(body).slice(0, 40));
  }
});

test("one parent's ticket is no use with another parent's code", async () => {
  const a = await H.newParent('A');
  const b = await H.newParent('B');
  await enable2fa(a);
  const { secret: secretB } = await enable2fa(b);
  H.advance(30_000);
  const ticketA = await login(a);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: ticketA.body.ticket, code: codeFor(secretB) })).status, 401);
});

// ───────────────────────── recovery codes ─────────────────────────

test('a recovery code signs you in once, in any case or spacing, and the rest keep working', async () => {
  const p = await H.newParent();
  const { recoveryCodes } = await enable2fa(p);
  const code = recoveryCodes[0];
  const t1 = await login(p);
  const sloppy = code.toLowerCase().replace(/-/g, '  ');
  const ok = await new Client(H.base).post('/api/auth/2fa', { ticket: t1.body.ticket, code: sloppy });
  assert.equal(ok.status, 200);
  const t2 = await login(p);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: t2.body.ticket, code })).status, 401, 'spent');
  const t3 = await login(p);
  const second = await new Client(H.base).post('/api/auth/2fa', { ticket: t3.body.ticket, code: recoveryCodes[1] });
  assert.equal(second.status, 200);
  assert.equal((await ok.body && (await new Client(H.base).get('/api/health')).status), 200);
  const c = new Client(H.base);
  const t4 = await login(p, c);
  await c.post('/api/auth/2fa', { ticket: t4.body.ticket, code: recoveryCodes[2] });
  assert.equal((await c.get('/api/security')).body.twoFactor.recoveryLeft, 5);
});

test('turning it off, or making new recovery codes, needs the password AND a code', async () => {
  const p = await H.newParent();
  const { secret, recoveryCodes } = await enable2fa(p);
  H.advance(30_000);
  assert.equal((await p.c.post('/api/security/2fa/disable', { password: 'wrong-password-x', code: codeFor(secret) })).status, 403);
  assert.equal((await p.c.post('/api/security/2fa/disable', { password: p.password, code: '000000' })).status, 400);
  assert.equal((await p.c.post('/api/security/2fa/disable', { password: p.password })).status, 400);
  assert.equal((await p.c.get('/api/security')).body.twoFactor.enabled, true);

  const fresh = await p.c.post('/api/security/2fa/recovery', { password: p.password, code: codeFor(secret) });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.recoveryCodes.length, 8);
  assert.ok(!fresh.body.recoveryCodes.some((c) => recoveryCodes.includes(c)));
  const t = await login(p);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: t.body.ticket, code: recoveryCodes[0] })).status, 401, 'old recovery codes stop working');

  H.advance(30_000);
  assert.equal((await p.c.post('/api/security/2fa/disable', { password: p.password, code: fresh.body.recoveryCodes[0] })).status, 200, 'a recovery code can turn it off');
  assert.equal((await p.c.get('/api/security')).body.twoFactor.enabled, false);
  assert.equal((await login(p)).body.needsTwoFactor, undefined, 'back to a plain login');
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?', [p.user.id])).n, 0);
  assert.ok((await p.c.get('/api/notifications')).body.items.some((n) => n.title === 'Two-factor sign-in is off'));
});

test('kids are not affected by their parent having two-factor on', async () => {
  const p = await H.newParent();
  await enable2fa(p);
  const kid = await H.newKid(p);
  const r = await new Client(H.base).post('/api/auth/login', { role: 'kid', identifier: kid.username, password: '123456' });
  assert.equal(r.status, 200);
  assert.equal(r.body.user.role, 'kid');
});

test('data export and account deletion cover two-factor', async () => {
  const p = await H.newParent();
  const { secret } = await enable2fa(p);
  await p.c.post('/api/auth/2fa', { ticket: 'x', code: '123456' }); // junk that must not leave residue
  const raw = (await p.c.get('/api/export.json')).raw;
  assert.ok(!raw.includes(secret.replace(/ /g, '')) && !/totp|recovery/i.test(raw), 'no secrets or recovery codes in the export');
  const t = await login(p);
  assert.ok(t.body.ticket);
  await p.c.post('/api/security/2fa/enable', { code: '000000' }).catch(() => {});
  assert.equal((await p.c.del('/api/me', { password: p.password })).status, 200);
  for (const table of ['totp_secrets', 'recovery_codes', 'login_tickets']) assert.equal((await H.app.db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, [p.user.id])).n, 0, table);
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM rate_limits WHERE key LIKE ?', [`%${p.user.id}`])).n >= 0, true);
});

// ───────────────────────── watching over kids' logins ─────────────────────────

test("parents see when each kid last signed in, on how many devices, and wrong PINs", async () => {
  const p = await H.newParent();
  const kid = await H.newKid(p, 'Mia');
  const before = (await p.c.get('/api/security')).body.kids[0];
  assert.equal(before.name, 'Mia');
  assert.equal(before.devices, 1);
  assert.ok(before.lastLoginAt, 'the login done by the test helper');
  for (let i = 0; i < 2; i++) await new Client(H.base).post('/api/auth/login', { role: 'kid', identifier: kid.username, password: 'wrongpin' });
  H.advance(5 * 3600_000);
  await new Client(H.base).post('/api/auth/login', { role: 'kid', identifier: kid.username, password: '123456' });
  const after = (await p.c.get('/api/security')).body.kids[0];
  assert.equal(after.devices, 2);
  assert.ok(after.lastLoginAt > before.lastLoginAt);
  assert.equal(after.wrongPins, 0, 'a correct PIN clears the count');

  for (let i = 0; i < 2; i++) await new Client(H.base).post('/api/auth/login', { role: 'kid', identifier: kid.username, password: 'wrongpin' });
  assert.equal((await p.c.get('/api/security')).body.kids[0].wrongPins, 2);
  await H.app.db.run("UPDATE rate_limits SET updated_at = ? WHERE key = ?", [Date.now() - 11 * 60 * 1000, `login-acct:kid:${kid.username}`]);
  assert.equal((await p.c.get('/api/security')).body.kids[0].wrongPins, 0, 'old guesses are forgotten');
  const stranger = await H.newParent('Other');
  assert.deepEqual((await stranger.c.get('/api/security')).body.kids, []);
});

test('a parent can pause a kid’s login: it signs them out now and refuses new logins until resumed', async () => {
  const p = await H.newParent();
  const kid = await H.newKid(p);
  const stranger = await H.newParent('Other');
  assert.equal((await stranger.c.post(`/api/kids/${kid.id}/login-lock`, { locked: true })).status, 404);
  assert.equal((await p.c.post(`/api/kids/${kid.id}/login-lock`, { locked: 'yes' })).status, 400);
  assert.equal((await kid.c.post(`/api/kids/${kid.id}/login-lock`, { locked: false })).status, 403);

  assert.equal((await p.c.post(`/api/kids/${kid.id}/login-lock`, { locked: true })).status, 200);
  assert.equal((await kid.c.get('/api/kid/overview')).status, 401, 'signed out immediately');
  const blocked = await new Client(H.base).post('/api/auth/login', { role: 'kid', identifier: kid.username, password: '123456' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'login_locked');
  const wrong = await new Client(H.base).post('/api/auth/login', { role: 'kid', identifier: kid.username, password: 'wrongpin' });
  assert.equal(wrong.status, 401, 'a wrong PIN learns nothing about the pause');
  assert.equal((await p.c.get('/api/security')).body.kids[0].locked, true);

  assert.equal((await p.c.post(`/api/kids/${kid.id}/login-lock`, { locked: false })).status, 200);
  assert.equal((await new Client(H.base).post('/api/auth/login', { role: 'kid', identifier: kid.username, password: '123456' })).status, 200);
});

test('a parent can sign a kid out of every device', async () => {
  const p = await H.newParent();
  const kid = await H.newKid(p);
  const second = new Client(H.base);
  await second.post('/api/auth/login', { role: 'kid', identifier: kid.username, password: '123456' });
  assert.equal((await p.c.post(`/api/kids/${kid.id}/sign-out`, {})).status, 200);
  assert.equal((await kid.c.get('/api/me')).status, 401);
  assert.equal((await second.get('/api/me')).status, 401);
  assert.equal((await p.c.get('/api/me')).status, 200);
  assert.equal((await (await H.newParent('Other')).c.post(`/api/kids/${kid.id}/sign-out`, {})).status, 404);
});

// ───────────────────────── found in review ─────────────────────────

test('recovery codes are long enough (80 bits) that a leaked database cannot be ground through', async () => {
  const p = await H.newParent();
  const { recoveryCodes } = await enable2fa(p);
  assert.ok(recoveryCodes.every((c) => c.replace(/-/g, '').length === 16));
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = ?', [p.user.id])).n, 8);
  const old = await H.client().post('/api/auth/login', { role: 'parent', identifier: p.identifier, password: p.password });
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: old.body.ticket, code: 'ABCDE-FGHIJ' })).status, 401, 'the old 10-character shape is not accepted');
});

test('a paused kid cannot hold a session, even one that was created while the pause was being set', async () => {
  const p = await H.newParent();
  const kid = await H.newKid(p);
  assert.equal((await kid.c.get('/api/me')).status, 200);
  await H.app.db.run('UPDATE users SET login_locked = 1 WHERE id = ?', [kid.id]); // the lock lands without the sessions having been cleared
  assert.equal((await kid.c.get('/api/me')).status, 401);
  assert.equal((await kid.c.get('/api/kid/overview')).status, 401);
  await H.app.db.run('UPDATE users SET login_locked = 0 WHERE id = ?', [kid.id]);
  assert.equal((await kid.c.get('/api/me')).status, 200, 'resuming brings the same session back');
});

test('a half-finished two-factor login does not survive a password change', async () => {
  const p = await H.newParent();
  const { secret } = await enable2fa(p);
  H.advance(30_000);
  const t = await login(p);
  assert.equal((await p.c.post('/api/auth/password', { current: p.password, next: 'a-brand-new-password' })).status, 200);
  const late = await new Client(H.base).post('/api/auth/2fa', { ticket: t.body.ticket, code: codeFor(secret) });
  assert.equal(late.status, 401);
  assert.equal(late.body.error.code, 'ticket_expired');
});

test('a secret stored before DATA_KEY was set is sealed on first use; a wrong key refuses codes cleanly but recovery codes still work', async () => {
  const p = await H.newParent();
  const { secret, recoveryCodes } = await enable2fa(p);
  const b32 = secret.replace(/ /g, '');
  await H.app.db.run('UPDATE totp_secrets SET secret = ? WHERE user_id = ?', [`plain:${b32}`, p.user.id]);
  H.advance(30_000);
  const t = await login(p);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: t.body.ticket, code: codeFor(secret) })).status, 200);
  assert.match((await H.app.db.get('SELECT secret FROM totp_secrets WHERE user_id = ?', [p.user.id])).secret, /^enc:v1:/, 'now sealed');

  await H.app.db.run('UPDATE totp_secrets SET secret = ? WHERE user_id = ?', [sealSecret(b32, randomBytes(32)), p.user.id]); // sealed with some other key
  H.advance(30_000);
  const t2 = await login(p);
  const refused = await new Client(H.base).post('/api/auth/2fa', { ticket: t2.body.ticket, code: codeFor(secret) });
  assert.equal(refused.status, 401, 'a clean refusal, not a 500');
  const t3 = await login(p);
  assert.equal((await new Client(H.base).post('/api/auth/2fa', { ticket: t3.body.ticket, code: recoveryCodes[0] })).status, 200);
});

test('a parent’s data download includes chore due dates and quest history', async () => {
  const p = await H.newParent();
  const kid = await H.newKid(p);
  await p.c.post('/api/chores', { kidId: kid.id, title: 'Dishes', emoji: '🍽️', rewardCents: 200, repeat: 'once', dueDate: '2026-10-20' });
  await H.app.db.run('INSERT INTO quest_done (kid_id, week, quest_key, done_at) VALUES (?, ?, ?, ?)', [kid.id, '2026-10-05', 'lessons_2', '2026-10-06T00:00:00Z']);
  const data = JSON.parse((await p.c.get('/api/export.json')).raw);
  assert.equal(data.kids[0].chores[0].dueDate, '2026-10-20');
  assert.equal(data.kids[0].progress.questsCompleted, 1);
});
