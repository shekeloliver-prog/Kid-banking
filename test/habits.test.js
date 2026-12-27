import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, Client, DAY } from './helpers.js';
import { MAX_PENDING_APPROVALS } from '../server/lib/approvals.js';
import { LOG_KEEP_DAYS } from '../server/lib/famlog.js';

let H;
before(async () => {
  H = await makeHarness();
});
after(() => H.close());
beforeEach(async () => {
  H.setNow('2026-10-12T12:00:00Z'); // a Monday
  for (const l of Object.values(H.app.limiters)) await l.clear();
});

async function family(funds = 50000, kidCents = 6000) {
  const parent = await H.newParent('Mum');
  await parent.c.post('/api/parent/funds', { amountCents: funds });
  const kid = await H.newKid(parent, 'Mia');
  if (kidCents) await parent.c.post(`/api/kids/${kid.id}/send`, { amountCents: kidCents });
  return { parent, kid };
}
const titles = async (who) => (await who.c.get('/api/notifications')).body.items.map((n) => n.title);
const setControls = (parent, kid, body) => parent.c.put(`/api/kids/${kid.id}/controls`, body);
const balance = async (kid) => (await kid.c.get('/api/kid/overview')).body.kid.balanceCents;
const joinAsCoParent = async (owner, name = 'Dad') => {
  const code = (await owner.c.post('/api/family/invites')).body.code;
  const c = new Client(H.base);
  const reg = await c.post('/api/auth/register', { name, email: `co${Math.random().toString(36).slice(2)}@example.com`, password: 'correct-horse-battery', timezone: 'UTC', inviteCode: code });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  return { c, user: reg.body.user };
};

// ───────────────────────── ask-first purchases ─────────────────────────

test('ask first: a parent sets an amount, bigger purchases wait for a yes, and the yes records the purchase', async () => {
  const { parent, kid } = await family();
  assert.equal((await setControls(parent, kid, { approvalOverCents: 50 })).status, 400, 'at least $1');
  const on = await setControls(parent, kid, { approvalOverCents: 2000 });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.approvalOverCents, 2000);
  assert.ok((await titles(kid)).some((t) => /Bigger purchases need a yes/.test(t)));
  assert.equal((await kid.c.get('/api/kid/overview')).body.kid.approvalOverCents, 2000, 'the kid knows the line');

  // under the line: spend as usual. At or over it: refused until a parent agrees.
  assert.equal((await kid.c.post('/api/kid/spend', { amountCents: 1999, category: 'food' })).status, 200);
  const blocked = await kid.c.post('/api/kid/spend', { amountCents: 2000, category: 'games', note: 'New game' });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'needs_approval');
  assert.match(blocked.body.error.message, /\$20\.00 or more need Mum’s OK first/);
  assert.equal(blocked.body.error.thresholdCents, 2000);
  assert.equal(await balance(kid), 6000 - 1999, 'nothing was spent');

  // asking for something under the line makes no sense
  assert.equal((await kid.c.post('/api/kid/spend-requests', { amountCents: 500, category: 'food' })).body.error.code, 'no_approval_needed');
  const ask = await kid.c.post('/api/kid/spend-requests', { amountCents: 2500, category: 'games', note: 'New game' });
  assert.equal(ask.status, 200, JSON.stringify(ask.body));
  assert.ok((await titles(parent)).some((t) => /Mia wants to spend \$25\.00/.test(t)));
  assert.equal((await parent.c.get('/api/me')).body.pending, 1, 'it shows in the badge');
  const pending = (await parent.c.get('/api/spend-approvals')).body.pending;
  assert.deepEqual(pending.map((p) => [p.kidName, p.amountCents, p.category, p.note]), [['Mia', 2500, 'games', 'New game']]);
  assert.equal((await parent.c.get('/api/parent/overview')).body.pendingApprovals.length, 1);
  assert.equal((await kid.c.get('/api/kid/overview')).body.approvals[0].status, 'pending');

  const yes = await parent.c.post(`/api/spend-approvals/${ask.body.id}/approve`, {});
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.equal(await balance(kid), 6000 - 1999 - 2500);
  assert.ok((await titles(kid)).some((t) => /Mum said yes to your \$25\.00 purchase/.test(t)));
  assert.equal((await parent.c.post(`/api/spend-approvals/${ask.body.id}/approve`, {})).status, 409, 'answered once');
  const feed = (await kid.c.get('/api/kid/activity')).body.items;
  assert.equal(feed[0].kind, 'spend');
  assert.equal(feed[0].amountCents, -2500);
  assert.equal((await parent.c.get('/api/spend-approvals')).body.recent[0].status, 'approved');
  await H.assertLedgerBalanced();
  // the parent is not also told "Mia spent $25": they just answered it themselves
  assert.ok(!(await titles(parent)).some((t) => /Mia spent \$25\.00/.test(t)));
});

test('ask first: a no changes nothing; limits and paused spending apply when the yes happens, and leave the ask open', async () => {
  const { parent, kid } = await family();
  await setControls(parent, kid, { approvalOverCents: 1000 });
  const a = (await kid.c.post('/api/kid/spend-requests', { amountCents: 1500, category: 'toys' })).body.id;
  const no = await parent.c.post(`/api/spend-approvals/${a}/decline`, { note: 'Let’s wait for your birthday' });
  assert.equal(no.status, 200);
  assert.equal(await balance(kid), 6000);
  assert.ok((await titles(kid)).some((t) => /Mum said not this time/.test(t)));

  const b = (await kid.c.post('/api/kid/spend-requests', { amountCents: 1500, category: 'toys' })).body.id;
  await setControls(parent, kid, { frozen: true });
  const frozen = await parent.c.post(`/api/spend-approvals/${b}/approve`, {});
  assert.equal(frozen.status, 400);
  assert.match(frozen.body.error.message, /Mia can't spend that right now\. Spending is paused for Mia\./);
  await setControls(parent, kid, { frozen: false, weeklyLimitCents: 1200 });
  const limited = await parent.c.post(`/api/spend-approvals/${b}/approve`, {});
  assert.equal(limited.body.error.code, 'over_limit');
  assert.match(limited.body.error.message, /Mia can't spend that right now\. They've reached their weekly spending limit|That's over their weekly limit/, 'said to the parent, not the kid');
  assert.equal((await parent.c.get('/api/spend-approvals')).body.pending.length, 1, 'still waiting');
  await setControls(parent, kid, { weeklyLimitCents: null });
  assert.equal((await parent.c.post(`/api/spend-approvals/${b}/approve`, {})).status, 200);
  await H.assertLedgerBalanced();
});

test('ask first: at most a few waiting, the kid can take one back, and nobody else can answer them', async () => {
  const { parent, kid } = await family();
  await setControls(parent, kid, { approvalOverCents: 1000 });
  const ids = [];
  for (let i = 0; i < MAX_PENDING_APPROVALS; i++) ids.push((await kid.c.post('/api/kid/spend-requests', { amountCents: 1000 + i, category: 'fun' })).body.id);
  assert.equal((await kid.c.post('/api/kid/spend-requests', { amountCents: 1100, category: 'fun' })).body.error.code, 'limit');
  assert.equal((await kid.c.del(`/api/kid/spend-requests/${ids[0]}`)).status, 200);
  assert.equal((await kid.c.del(`/api/kid/spend-requests/${ids[0]}`)).status, 404);
  assert.equal((await kid.c.post('/api/kid/spend-requests', { amountCents: 1100, category: 'fun' })).status, 200);
  const stranger = await H.newParent('Other');
  assert.equal((await stranger.c.post(`/api/spend-approvals/${ids[1]}/approve`, {})).status, 404);
  assert.equal((await stranger.c.get('/api/spend-approvals')).body.pending.length, 0);
  assert.equal((await kid.c.post(`/api/spend-approvals/${ids[1]}/approve`, {})).status, 403, 'kids cannot approve their own');
  assert.equal((await kid.c.post('/api/kid/spend-requests', { amountCents: 100000, category: 'fun' })).body.error.code, 'insufficient_funds');
  // turning it off lets the kid spend freely again
  await setControls(parent, kid, { approvalOverCents: null });
  assert.equal((await kid.c.post('/api/kid/spend', { amountCents: 3000, category: 'fun' })).status, 200);
  assert.ok((await titles(kid)).some((t) => /no longer need a yes/.test(t)));
});

test('ask first: a co-parent can answer, and the owner is told who did', async () => {
  const { parent, kid } = await family();
  const dad = await joinAsCoParent(parent);
  await setControls(parent, kid, { approvalOverCents: 1000 });
  const a = (await kid.c.post('/api/kid/spend-requests', { amountCents: 1200, category: 'books' })).body.id;
  assert.ok((await titles(dad)).some((t) => /Mia wants to spend/.test(t)), 'the co-parent hears about it too');
  assert.equal((await dad.c.post(`/api/spend-approvals/${a}/approve`, {})).status, 200);
  assert.ok((await titles(parent)).some((t) => /Dad approved Mia’s \$12\.00 purchase/.test(t)));
  assert.ok((await titles(kid)).some((t) => /Dad said yes/.test(t)));
});

// ───────────────────────── the family log ─────────────────────────

test('the family log says who changed what, newest first, and pages', async () => {
  const { parent, kid } = await family();
  const dad = await joinAsCoParent(parent);
  await setControls(dad, kid, { frozen: true, weeklyLimitCents: 2500 });
  await setControls(parent, kid, { frozen: false, allowance: { cents: 500, freq: 'weekly', day: 5, active: true }, approvalOverCents: 3000, autosavePct: 20 });
  await parent.c.put('/api/rules', { rules: ['Save first'] });
  await parent.c.post(`/api/kids/${kid.id}/password`, { password: '654321' });
  await parent.c.post('/api/chores', { kidId: kid.id, title: 'Dishes', emoji: '🍽️', rewardCents: 200, repeat: 'once' });
  const log = (await dad.c.get('/api/log')).body;
  const texts = log.items.map((i) => `${i.by ?? '-'}: ${i.text}`);
  assert.ok(texts.some((t) => /^Dad: Changed Mia’s settings: paused spending; set the weekly limit to \$25\.00$/.test(t)), texts.join('\n'));
  assert.ok(texts.some((t) => /^Mum: Changed Mia’s settings: turned spending back on; set the allowance to \$5\.00 weekly; made purchases of \$30\.00\+ ask first; set save-first to 20%$/.test(t)), texts.join('\n'));
  assert.ok(texts.some((t) => /^Mum: Updated the house rules \(1 rule\)$/.test(t)));
  assert.ok(texts.some((t) => /^Mum: Reset Mia’s PIN$/.test(t)));
  assert.ok(texts.some((t) => /^Mum: Added the chore “Dishes” for Mia \(\$2\.00\)$/.test(t)));
  assert.ok(texts.some((t) => /joined the family$/.test(t)));
  assert.ok(log.items[0].id > log.items[1].id, 'newest first');
  // pages
  for (let i = 0; i < 40; i++) await parent.c.put('/api/rules', { rules: [`Rule ${i}`] });
  const first = (await parent.c.get('/api/log')).body;
  assert.equal(first.items.length, 30);
  assert.ok(first.nextBefore);
  const next = (await parent.c.get(`/api/log?before=${first.nextBefore}`)).body;
  assert.ok(next.items.length > 0 && next.items[0].id < first.nextBefore);
  // not for kids (who have just been signed out by the PIN reset, so sign in again), not across families
  kid.password = '654321';
  await H.relogin(kid);
  assert.equal((await kid.c.get('/api/log')).status, 403);
  const stranger = await H.newParent('Other');
  assert.deepEqual((await stranger.c.get('/api/log')).body.items, []);
});

test('the family log records decisions and people, and goes away with the family or after six months', async () => {
  const { parent, kid } = await family();
  const req = (await kid.c.post('/api/kid/requests', { amountCents: 500, reason: 'Book' })).body.id;
  await parent.c.post(`/api/requests/${req}/approve`, {});
  const ask = (await parent.c.get('/api/log')).body.items.map((i) => i.text);
  assert.ok(ask.some((t) => /^Approved Mia’s request for \$5\.00 \(Book\)$/.test(t)));
  // six months on, the old lines are tidied away by the scheduled job
  H.advance((LOG_KEEP_DAYS + 1) * DAY);
  await H.relogin(parent);
  await parent.c.put('/api/rules', { rules: ['A fresh one'] });
  await H.app.bank.runScheduled();
  const after = (await parent.c.get('/api/log')).body.items.map((i) => i.text);
  assert.ok(!after.some((t) => /Approved Mia/.test(t)), 'old lines are gone');
  assert.ok(after.some((t) => /house rules/.test(t)), 'recent ones stay');
  // deleting the kid removes lines about them; deleting the family removes the lot
  await parent.c.del(`/api/kids/${kid.id}`, { password: parent.password });
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM family_log WHERE kid_id = ?', [kid.id])).n, 0);
  await parent.c.del('/api/me', { password: parent.password });
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM family_log WHERE family_id = ?', [parent.user.id])).n, 0);
});

// ───────────────────────── giving goals ─────────────────────────

test('a giving goal works like a savings goal, but the money is given: its own category, badge and wording', async () => {
  const { parent, kid } = await family(50000, 5000);
  assert.equal((await kid.c.post('/api/kid/goals', { name: 'X', emoji: '💝', targetCents: 500, kind: 'lend' })).status, 400);
  const g = (await kid.c.post('/api/kid/goals', { name: 'Animal shelter', emoji: '🐾', targetCents: 2000, kind: 'give' })).body.id;
  assert.equal((await kid.c.get('/api/kid/overview')).body.goals[0].kind, 'give');
  assert.equal((await kid.c.post(`/api/kid/goals/${g}/purchase`, {})).body.error.code, 'not_funded');
  assert.equal((await kid.c.post(`/api/kid/goals/${g}/save`, { amountCents: 2000 })).status, 200);
  assert.equal((await kid.c.post(`/api/kid/goals/${g}/purchase`, {})).status, 200);
  assert.ok((await titles(parent)).some((t) => /Mia gave to "Animal shelter"/.test(t)));
  const tx = (await kid.c.get('/api/kid/activity')).body.items.find((i) => i.kind === 'goal_purchase');
  assert.equal(tx.category, 'giving');
  const badges = (await kid.c.get('/api/kid/overview')).body.badges;
  assert.equal(badges.find((b) => b.key === 'giver').earned, true);
  const ins = (await parent.c.get('/api/insights?days=30')).body;
  assert.ok(ins.categories.some((c) => c.category === 'giving' && c.spentCents === 2000), JSON.stringify(ins.categories));
  assert.equal((await kid.c.get('/api/kid/insights?days=30')).body.gaveCents, 2000);
  await H.assertLedgerBalanced();
  // and a kid can simply record a gift as a purchase category
  assert.equal((await kid.c.post('/api/kid/spend', { amountCents: 100, category: 'giving' })).status, 200);
});

// ───────────────────────── save first ─────────────────────────

test('save first: a share of each allowance goes into the first unfinished goal; the rest stays spendable', async () => {
  const { parent, kid } = await family(50000, 0);
  assert.equal((await setControls(parent, kid, { autosavePct: 15 })).status, 400, 'only 0, 10 … 50');
  assert.equal((await setControls(parent, kid, { autosavePct: 100 })).status, 400);
  const g1 = (await kid.c.post('/api/kid/goals', { name: 'Scooter', emoji: '🛹', targetCents: 3000 })).body.id;
  await kid.c.post('/api/kid/goals', { name: 'Book', emoji: '📚', targetCents: 1500 });
  assert.equal((await setControls(parent, kid, { autosavePct: 20, allowance: { cents: 1000, freq: 'weekly', day: 0, active: true } })).status, 200);
  assert.ok((await titles(kid)).some((t) => /Save first is on/.test(t)));
  H.advance(8 * DAY);
  await H.relogin(parent, kid);
  await H.app.bank.runScheduled();
  const ov = (await kid.c.get('/api/kid/overview')).body;
  assert.equal(ov.kid.balanceCents, 800, '$10 arrived, $2 of it went into the goal');
  const goals = ov.goals.filter((g) => g.status === 'active');
  assert.equal(goals.find((g) => g.id === g1).savedCents, 200, 'the first goal');
  assert.equal(goals.find((g) => g.id !== g1).savedCents, 0);
  assert.ok((await titles(kid)).some((t) => /Allowance day! \$10\.00 arrived/.test(t)));
  assert.match((await kid.c.get('/api/notifications')).body.items.find((n) => /Allowance day/.test(n.title)).body, /\$2\.00 went straight into “Scooter”/);
  await H.assertLedgerBalanced();
  // nothing is created: the parent paid exactly the allowance
  assert.equal((await parent.c.get('/api/parent/overview')).body.balanceCents, 50000 - 1000);
});

test('save first: skips giving goals and finished ones, never overfills, and does nothing without a goal', async () => {
  const { parent, kid } = await family(50000, 0);
  await setControls(parent, kid, { autosavePct: 50, allowance: { cents: 1000, freq: 'weekly', day: 0, active: true } });
  H.advance(8 * DAY);
  await H.relogin(parent, kid);
  await H.app.bank.runScheduled(); // no goal at all
  assert.equal(await balance(kid), 1000, 'the kid keeps all of it');
  await kid.c.post('/api/kid/goals', { name: 'Shelter', emoji: '🐾', targetCents: 5000, kind: 'give' });
  const near = (await kid.c.post('/api/kid/goals', { name: 'Almost', emoji: '🎯', targetCents: 1100 })).body.id;
  await kid.c.post(`/api/kid/goals/${near}/save`, { amountCents: 1000 });
  H.advance(7 * DAY);
  await H.relogin(parent, kid);
  await H.app.bank.runScheduled();
  const goals = (await kid.c.get('/api/kid/overview')).body.goals;
  assert.equal(goals.find((g) => g.name === 'Almost').savedCents, 1100, 'only the $1 it still needed (not the $5 share)');
  assert.equal(goals.find((g) => g.name === 'Shelter').savedCents, 0, 'a giving goal is not a savings target');
  assert.equal(await balance(kid), 1000 - 1000 + 1000 - 100, 'the rest stayed spendable');
  await H.assertLedgerBalanced();
  assert.equal((await setControls(parent, kid, { autosavePct: 0 })).body.autosavePct, 0);
});

// ───────────────────────── asking for help ─────────────────────────

test('a kid can ask for help with a goal once a day; it tells every parent and moves no money', async () => {
  const { parent, kid } = await family(50000, 0);
  const dad = await joinAsCoParent(parent);
  const g = (await kid.c.post('/api/kid/goals', { name: 'Scooter', emoji: '🛹', targetCents: 6000 })).body.id;
  const ask = await kid.c.post(`/api/kid/goals/${g}/ask-help`, {});
  assert.equal(ask.status, 200, JSON.stringify(ask.body));
  for (const p of [parent, dad]) assert.ok((await titles(p)).some((t) => /Mia would love help with “Scooter”/.test(t)));
  const body = (await parent.c.get('/api/notifications')).body.items.find((n) => /would love help/.test(n.title)).body;
  assert.match(body, /\$60\.00 to go/);
  assert.equal((await kid.c.post(`/api/kid/goals/${g}/ask-help`, {})).body.error.code, 'already_asked');
  assert.ok((await kid.c.get('/api/kid/overview')).body.goals[0].helpAskedAt);
  H.advance(25 * 60 * 60 * 1000);
  await H.relogin(kid);
  assert.equal((await kid.c.post(`/api/kid/goals/${g}/ask-help`, {})).status, 200, 'a day later is fine');
  assert.equal(await balance(kid), 0);
  const other = await family();
  assert.equal((await other.kid.c.post(`/api/kid/goals/${g}/ask-help`, {})).status, 404);
  const done = (await kid.c.post('/api/kid/goals', { name: 'Tiny', emoji: '🎁', targetCents: 100 })).body.id;
  await parent.c.post(`/api/kids/${kid.id}/goals/${done}/chip-in`, { amountCents: 100 });
  assert.equal((await kid.c.post(`/api/kid/goals/${done}/ask-help`, {})).body.error.code, 'over_target');
});

// ───────────────────────── a kid's own look at their money ─────────────────────────

test("a kid's insights add up what came in, what went out and what was put away", async () => {
  const { parent, kid } = await family(50000, 3000);
  const chore = (await parent.c.post('/api/chores', { kidId: kid.id, title: 'Dishes', emoji: '🍽️', rewardCents: 400, repeat: 'once' })).body.id;
  const claim = (await kid.c.post(`/api/kid/chores/${chore}/claim`)).body.id;
  await parent.c.post(`/api/chore-claims/${claim}/approve`, {});
  await kid.c.post('/api/kid/spend', { amountCents: 700, category: 'food' });
  await kid.c.post('/api/kid/spend', { amountCents: 300, category: 'games' });
  const g = (await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 9000 })).body.id;
  await kid.c.post(`/api/kid/goals/${g}/save`, { amountCents: 1500 });
  const d = (await kid.c.get('/api/kid/insights?days=30')).body;
  assert.equal(d.earned.totalCents, 3400);
  assert.equal(d.earned.choresCents, 400);
  assert.equal(d.earned.giftsCents, 3000);
  assert.equal(d.spentCents, 1000);
  assert.equal(d.savedCents, 1500);
  assert.deepEqual(d.categories.map((c) => [c.category, c.spentCents]), [['food', 700], ['games', 300]]);
  assert.equal((await kid.c.get('/api/kid/insights?days=5')).body.days, 30, 'only the offered ranges');
  assert.equal((await parent.c.get('/api/kid/insights')).status, 403);
});

// ───────────────────────── the weekly save quest ─────────────────────────

test('the "save up" quest needs a real dollar put away, net of anything taken back out', async () => {
  const { parent, kid } = await family(50000, 5000);
  await H.app.db.run('INSERT OR REPLACE INTO quest_weeks (kid_id, week, quests) VALUES (?, ?, ?)', [kid.id, '2026-10-12', JSON.stringify(['save_goal', 'new_goal', 'lessons_2'])]);
  const g = (await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 9000 })).body.id;
  const quest = async () => (await kid.c.get('/api/kid/overview')).body.progress.quests.find((q) => q.key === 'save_goal');
  await kid.c.post(`/api/kid/goals/${g}/save`, { amountCents: 1 });
  await kid.c.post(`/api/kid/goals/${g}/withdraw`, { amountCents: 1 });
  assert.equal((await quest()).done, false, 'a cent saved and taken back is not saving');
  await kid.c.post(`/api/kid/goals/${g}/save`, { amountCents: 99 });
  assert.equal((await quest()).done, false, 'less than a dollar is not enough');
  await kid.c.post(`/api/kid/goals/${g}/save`, { amountCents: 1 });
  assert.equal((await quest()).done, true, 'a dollar, put away and kept');
  void parent;
});

test('the export includes ask-first and save-first settings and the purchases asked about', async () => {
  const { parent, kid } = await family();
  await setControls(parent, kid, { approvalOverCents: 1000, autosavePct: 30 });
  await kid.c.post('/api/kid/spend-requests', { amountCents: 1500, category: 'toys', note: 'Lego' });
  const exp = (await parent.c.get('/api/export.json')).body.kids[0];
  assert.equal(exp.controls.askFirstOverCents, 1000);
  assert.equal(exp.controls.saveFirstPercent, 30);
  assert.deepEqual(exp.askFirstPurchases.map((a) => [a.amountCents, a.note, a.status]), [[1500, 'Lego', 'pending']]);
});
