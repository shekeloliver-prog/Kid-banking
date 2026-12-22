import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, Client, DAY } from './helpers.js';
import { normaliseInvite, validInviteShape, MAX_CO_PARENTS } from '../server/lib/coparents.js';

let H;
before(async () => {
  H = await makeHarness();
});
after(() => H.close());
beforeEach(async () => {
  H.setNow('2026-10-12T12:00:00Z');
  for (const l of Object.values(H.app.limiters)) await l.clear();
});

/** Owner with funds and one kid, plus a co-parent who joined with an invite. */
async function family() {
  const owner = await H.newParent('Mum');
  await owner.c.post('/api/parent/funds', { amountCents: 20000 });
  const kid = await H.newKid(owner, 'Mia');
  const invite = await owner.c.post('/api/family/invites');
  assert.equal(invite.status, 200, JSON.stringify(invite.body));
  const co = new Client(H.base);
  const email = `co-${Math.random().toString(36).slice(2)}@example.com`;
  const reg = await co.post('/api/auth/register', { name: 'Dad', email, password: 'correct-horse-battery', timezone: 'UTC', inviteCode: invite.body.code });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  return { owner, kid, co: { c: co, user: reg.body.user, email, password: 'correct-horse-battery' }, invite: invite.body };
}

test('invite codes are forgiving to type but strict to check', () => {
  assert.equal(normaliseInvite(' abcde-fgh23 '), 'ABCDEFGH23');
  assert.ok(validInviteShape('ABCDEFGH23'));
  assert.ok(!validInviteShape('ABCDEFGH2'), 'too short');
  assert.ok(!validInviteShape('ABCDEFGH2O'), "no letter O: it looks like a zero");
});

test('an invite brings a second parent into the same family, with their own login', async () => {
  const { owner, kid, co } = await family();
  assert.equal(co.user.isOwner, false);
  const me = await co.c.get('/api/me');
  assert.equal(me.body.user.plan, 'practice');
  // they see the owner's kids and money
  const ov = await co.c.get('/api/parent/overview');
  assert.equal(ov.body.balanceCents, 20000);
  assert.equal(ov.body.kids.length, 1);
  assert.equal(ov.body.kids[0].id, kid.id);
  // and the roster has both of them, owner first
  const fam = await co.c.get('/api/family');
  assert.deepEqual(fam.body.members.map((m) => [m.name, m.role]), [['Mum', 'owner'], ['Dad', 'co-parent']]);
  assert.equal(fam.body.isOwner, false);
  assert.deepEqual(fam.body.invites, [], 'only the owner sees invites');
  // the owner was told
  const n = await owner.c.get('/api/notifications');
  assert.ok(n.body.items.some((i) => /Dad joined your family/.test(i.title)));
});

test('a co-parent can run the family: send money, approve requests, set chores, and the kid sees whose hand it was', async () => {
  const { owner, kid, co } = await family();
  const sent = await co.c.post(`/api/kids/${kid.id}/send`, { amountCents: 1500, note: 'Movie money' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.balanceCents, 18500, "it came out of the family's account");
  const kidNote = await kid.c.get('/api/notifications');
  assert.ok(kidNote.body.items.some((i) => /Dad sent you \$15\.00/.test(i.title)), JSON.stringify(kidNote.body.items.map((i) => i.title)));
  const kidFeed = await kid.c.get('/api/kid/activity');
  assert.equal(kidFeed.body.items[0].counterparty, 'Dad');
  // the owner sees who did it, and is told about it
  const feed = await owner.c.get('/api/activity');
  const row = feed.body.items.find((i) => i.kind === 'send');
  assert.equal(row.by, 'Dad');
  const ownerNote = await owner.c.get('/api/notifications');
  assert.ok(ownerNote.body.items.some((i) => /Dad sent Mia \$15\.00/.test(i.title)), JSON.stringify(ownerNote.body.items.map((i) => i.title)));
  // the owner's own actions carry no "by"
  await owner.c.post(`/api/kids/${kid.id}/send`, { amountCents: 100 });
  const feed2 = await owner.c.get('/api/activity');
  assert.equal(feed2.body.items.find((i) => i.kind === 'send' && i.amountCents === -100).by, undefined);

  // a kid's request goes to everyone; either parent can answer it
  const req = await kid.c.post('/api/kid/requests', { amountCents: 500, reason: 'Book' });
  assert.equal(req.status, 200);
  const approved = await co.c.post(`/api/requests/${req.body.id}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal((await owner.c.get('/api/requests')).body.items.find((r) => r.id === req.body.id).status, 'approved');
  // chores
  const chore = await co.c.post('/api/chores', { kidId: kid.id, title: 'Dishes', emoji: '🍽️', rewardCents: 200, recurring: false });
  assert.equal(chore.status, 200, JSON.stringify(chore.body));
  assert.equal((await owner.c.get('/api/chores')).body.chores.length, 1);
});

test("only the owner touches the family's cards, deletes the account or removes people", async () => {
  const { owner, kid, co } = await family();
  for (const [method, path] of [['get', '/api/payments'], ['post', '/api/payments/card/setup'], ['post', '/api/payments/charge'], ['get', '/api/export.json'], ['post', '/api/family/invites']]) {
    const r = await co.c[method](path, {});
    assert.equal(r.status, 403, `${method} ${path} → ${r.status}`);
    assert.equal(r.body.error.code, 'owner_only');
  }
  assert.equal((await co.c.del('/api/me', { password: co.password })).status, 403);
  assert.equal((await co.c.del(`/api/kids/${kid.id}`, { password: co.password })).status, 403);
  // but a kid still exists afterwards
  assert.equal((await owner.c.get(`/api/kids/${kid.id}`)).status, 200);
  // and the co-parent can't remove the owner
  const fam = await co.c.get('/api/family');
  assert.equal((await co.c.del(`/api/family/members/${fam.body.members[0].id}`, { password: co.password })).status, 403);
});

test('an invite works once, expires, can be revoked, and a wrong guess is indistinguishable from an expired one', async () => {
  const owner = await H.newParent('Mum');
  const make = async () => (await owner.c.post('/api/family/invites')).body;
  const join = async (code) => new Client(H.base).post('/api/auth/register', { name: 'Dad', email: `d${Math.random().toString(36).slice(2)}@example.com`, password: 'correct-horse-battery', timezone: 'UTC', inviteCode: code });

  const a = await make();
  assert.equal((await join(a.code.toLowerCase().replace('-', ' '))).status, 200, 'case and spacing are forgiven');
  const again = await join(a.code);
  assert.equal(again.status, 400);
  assert.equal(again.body.error.code, 'invite_invalid');

  const b = await make();
  H.advance(8 * DAY);
  await H.relogin(owner); // sessions last 7 days too
  const late = await join(b.code);
  assert.equal(late.status, 400);
  assert.equal(late.body.error.message, again.body.error.message, 'same wording for every failure');
  assert.equal((await join('AAAAA-AAAAA')).body.error.message, again.body.error.message);

  const c = await make();
  const list = await owner.c.get('/api/family');
  assert.equal(list.body.invites.length, 1, 'the expired and used ones are gone from the list');
  assert.equal((await owner.c.del(`/api/family/invites/${list.body.invites[0].id}`)).status, 200);
  assert.equal((await join(c.code)).status, 400, 'a revoked invite is dead');
});

test('guessing invite codes is rate-limited', async () => {
  let last;
  for (let i = 0; i < 12; i++) {
    last = await new Client(H.base).post('/api/auth/register', { name: 'X', email: `g${i}@example.com`, password: 'correct-horse-battery', timezone: 'UTC', inviteCode: 'ZZZZZ-ZZZZZ' });
  }
  assert.equal(last.status, 429);
});

test(`a family has at most ${MAX_CO_PARENTS} co-parents, counting invites that are waiting`, async () => {
  const owner = await H.newParent('Mum');
  for (let i = 0; i < MAX_CO_PARENTS; i++) assert.equal((await owner.c.post('/api/family/invites')).status, 200);
  const over = await owner.c.post('/api/family/invites');
  assert.equal(over.status, 400);
  assert.equal(over.body.error.code, 'limit');
});

test('the owner can remove a co-parent (with their password); what the co-parent did stays', async () => {
  const { owner, kid, co } = await family();
  await co.c.post(`/api/kids/${kid.id}/send`, { amountCents: 300 });
  await co.c.post(`/api/kids/${kid.id}/cheers`, { emoji: '🌟', message: 'Great job' });
  const fam = await owner.c.get('/api/family');
  const dad = fam.body.members.find((m) => m.name === 'Dad');
  assert.equal((await owner.c.del(`/api/family/members/${dad.id}`, { password: 'wrong-password-here' })).status, 403);
  assert.equal((await owner.c.del(`/api/family/members/${dad.id}`, { password: owner.password })).status, 200);
  // their login is gone, and so is their session
  assert.equal((await co.c.get('/api/me')).status, 401);
  assert.equal((await new Client(H.base).post('/api/auth/login', { role: 'parent', identifier: co.email, password: co.password })).status, 401);
  // the family's records are intact: the money moved, the cheer is still there (now from the owner), and nothing names Dad as the doer
  const feed = await owner.c.get('/api/activity');
  assert.equal(feed.body.items.find((i) => i.kind === 'send').by, undefined);
  assert.equal((await kid.c.get('/api/kid/overview')).body.cheers.length, 1);
  assert.equal((await owner.c.get('/api/family')).body.members.length, 1);
});

test('a co-parent can leave (with their password), the owner cannot', async () => {
  const { owner, co } = await family();
  assert.equal((await co.c.post('/api/family/leave', { password: 'nope-nope-nope' })).status, 403);
  assert.equal((await co.c.post('/api/family/leave', { password: co.password })).status, 200);
  assert.equal((await co.c.get('/api/me')).status, 401);
  const left = await owner.c.post('/api/family/leave', { password: owner.password });
  assert.equal(left.status, 403);
  assert.equal(left.body.error.code, 'owner_only');
  const n = await owner.c.get('/api/notifications');
  assert.ok(n.body.items.some((i) => /Dad left your family/.test(i.title)));
});

test("deleting the owner's account takes the co-parents' logins with it", async () => {
  const { owner, co } = await family();
  assert.equal((await owner.c.del('/api/me', { password: owner.password })).status, 200);
  assert.equal((await new Client(H.base).post('/api/auth/login', { role: 'parent', identifier: co.email, password: co.password })).status, 401);
  const left = await H.app.db.get('SELECT COUNT(*) AS n FROM users WHERE family_owner_id = ?', [owner.user.id]);
  assert.equal(left.n, 0);
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM family_invites WHERE owner_id = ?', [owner.user.id])).n, 0);
});

test("a co-parent's own settings are their own: name, password, devices — not the family's time zone", async () => {
  const { owner, co } = await family();
  await owner.c.patch('/api/me', { name: 'Mum', timezone: 'America/New_York' });
  const r = await co.c.patch('/api/me', { name: 'Daddy', timezone: 'Asia/Tokyo' });
  assert.equal(r.status, 200);
  assert.equal(r.body.user.name, 'Daddy');
  assert.equal(r.body.user.timezone, 'America/New_York', "they show the family's zone, which only the owner sets");
  assert.equal((await owner.c.get('/api/me')).body.user.timezone, 'America/New_York');
  // two-factor is per person
  const setup = await co.c.post('/api/security/2fa/setup', { password: co.password });
  assert.equal(setup.status, 200);
  assert.equal((await owner.c.get('/api/security')).body.twoFactor.enabled, false);
});

test('a kid is not a parent and cannot reach the family routes, and strangers cannot read someone else\'s family', async () => {
  const { kid } = await family();
  assert.equal((await kid.c.get('/api/family')).status, 403);
  const stranger = await H.newParent('Other');
  const roster = await stranger.c.get('/api/family');
  assert.equal(roster.body.members.length, 1, "a stranger's roster is only themselves");
  assert.equal((await stranger.c.get(`/api/kids/${kid.id}`)).status, 404);
  assert.equal((await stranger.c.post(`/api/kids/${kid.id}/send`, { amountCents: 100 })).status, 404);
});

test("what the kids do reaches every parent, but security notices and cards stay with the person they're about", async () => {
  const { owner, kid, co } = await family();
  await kid.c.post('/api/kid/requests', { amountCents: 500, reason: 'Book' });
  const titles = async (p) => (await p.c.get('/api/notifications')).body.items.map((i) => i.title);
  assert.ok((await titles(owner)).some((t) => /Mia asked for \$5\.00/.test(t)));
  assert.ok((await titles(co)).some((t) => /Mia asked for \$5\.00/.test(t)), 'the co-parent hears about the request too');
  // the owner turns on two-factor: that is nobody else's business
  const setup = await owner.c.post('/api/security/2fa/setup', { password: owner.password });
  const { base32Decode, hotp, stepOf } = await import('../server/lib/security.js');
  const code = hotp(base32Decode(setup.body.secret.replace(/\s/g, '')), stepOf(H.clock().getTime()));
  assert.equal((await owner.c.post('/api/security/2fa/enable', { code })).status, 200);
  assert.ok((await titles(owner)).some((t) => /Two-factor sign-in is on/.test(t)));
  assert.ok(!(await titles(co)).some((t) => /Two-factor/.test(t)), 'the co-parent is not told');
});

test("removing a co-parent also clears their login-throttle rows", async () => {
  const { owner, co } = await family();
  await new Client(H.base).post('/api/auth/login', { role: 'parent', identifier: co.email, password: 'wrong-password-x' });
  const rows = () => H.app.db.get("SELECT COUNT(*) AS n FROM rate_limits WHERE key LIKE ?", [`%${co.email}%`]);
  assert.ok((await rows()).n > 0, 'a failed login left a throttle row');
  const dad = (await owner.c.get('/api/family')).body.members.find((m) => m.name === 'Dad');
  await owner.c.del(`/api/family/members/${dad.id}`, { password: owner.password });
  assert.equal((await rows()).n, 0);
});
