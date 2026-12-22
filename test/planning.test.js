import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { goalPlan, daysBetween, MAX_PENDING_OFFERS } from '../server/lib/planning.js';
import { makeHarness, DAY } from './helpers.js';

let H;
before(async () => {
  H = await makeHarness();
});
after(() => H.close());
beforeEach(async () => {
  H.setNow('2026-10-12T12:00:00Z'); // a Monday
  for (const l of Object.values(H.app.limiters)) await l.clear();
});

async function family(funds = 50000) {
  const parent = await H.newParent('Mum');
  await parent.c.post('/api/parent/funds', { amountCents: funds });
  const kid = await H.newKid(parent, 'Mia');
  return { parent, kid };
}
const goal = (g) => ({ status: 'active', target_cents: 10000, saved_cents: 0, target_date: null, ...g });

test('goal plans: money still missing, per week from today, and what "late" and "funded" mean', () => {
  assert.equal(daysBetween('2026-10-12', '2026-10-26'), 14);
  assert.equal(daysBetween('2026-10-26', '2026-10-12'), -14);
  assert.equal(goalPlan(goal({}), '2026-10-12'), null, 'no date, no plan');
  assert.equal(goalPlan(goal({ target_date: '2026-11-01', status: 'purchased' }), '2026-10-12'), null);
  assert.deepEqual(goalPlan(goal({ target_date: '2026-11-09', saved_cents: 2000 }), '2026-10-12'), { daysLeft: 28, needCents: 8000, perWeekCents: 2000, late: false, funded: false });
  assert.equal(goalPlan(goal({ target_date: '2026-10-14' }), '2026-10-12').perWeekCents, 10000, 'less than a week left means all of it');
  assert.equal(goalPlan(goal({ target_date: '2026-10-13', saved_cents: 3333 }), '2026-10-12').perWeekCents, 6667, 'rounded up so the plan never falls short');
  assert.deepEqual(goalPlan(goal({ target_date: '2026-10-01', saved_cents: 100 }), '2026-10-12'), { daysLeft: -11, needCents: 9900, perWeekCents: 9900, late: true, funded: false });
  assert.deepEqual(goalPlan(goal({ target_date: '2026-10-20', saved_cents: 10000 }), '2026-10-12'), { daysLeft: 8, needCents: 0, perWeekCents: 0, late: false, funded: true });
});

test('a goal can have a date, set when it is made or later, with sensible limits', async () => {
  const { parent, kid } = await family();
  const bad = await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 8000, targetDate: '2026-10-01' });
  assert.equal(bad.status, 400, 'not in the past');
  assert.equal((await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 8000, targetDate: '2040-01-01' })).status, 400, 'not decades away');
  assert.equal((await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 8000, targetDate: '2026-02-30' })).status, 400, 'a real date');
  const made = await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 8000, targetDate: '2026-11-09' });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ov = (await kid.c.get('/api/kid/overview')).body;
  const g = ov.goals[0];
  assert.equal(g.targetDate, '2026-11-09');
  assert.deepEqual(g.plan, { daysLeft: 28, needCents: 8000, perWeekCents: 2000, late: false, funded: false });
  // a parent sees it too
  assert.equal((await parent.c.get(`/api/kids/${kid.id}`)).body.goals[0].targetDate, '2026-11-09');
  // change and clear it
  assert.equal((await kid.c.patch(`/api/kid/goals/${made.body.id}`, { targetDate: '2026-12-24' })).body.targetDate, '2026-12-24');
  assert.equal((await kid.c.patch(`/api/kid/goals/${made.body.id}`, { targetDate: null })).body.targetDate, null);
  assert.equal((await (await kid.c.get('/api/kid/overview')).body.goals[0].plan), null);
  // nobody else's goal
  const other = await family();
  assert.equal((await other.kid.c.patch(`/api/kid/goals/${made.body.id}`, { targetDate: '2026-12-24' })).status, 404);
});

test("chip-in: the parent's own money goes into the goal, exactly that amount, never past what it needs", async () => {
  const { parent, kid } = await family(5000);
  const g = (await kid.c.post('/api/kid/goals', { name: 'Skates', emoji: '🛹', targetCents: 3000 })).body.id;
  const r = await parent.c.post(`/api/kids/${kid.id}/goals/${g}/chip-in`, { amountCents: 1200 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.balanceCents, 3800);
  assert.equal(r.body.reached, false);
  const ov = (await kid.c.get('/api/kid/overview')).body;
  assert.equal(ov.goals[0].savedCents, 1200);
  assert.equal(ov.kid.balanceCents, 0, 'it went straight into the goal');
  assert.ok((await kid.c.get('/api/notifications')).body.items.some((i) => /Mum put \$12\.00 toward Skates/.test(i.title)));
  const over = await parent.c.post(`/api/kids/${kid.id}/goals/${g}/chip-in`, { amountCents: 2000 });
  assert.equal(over.status, 400);
  assert.equal(over.body.error.code, 'over_target');
  const poor = await parent.c.post(`/api/kids/${kid.id}/goals/${g}/chip-in`, { amountCents: 1800 });
  assert.equal(poor.status, 200);
  assert.equal(poor.body.reached, true);
  assert.equal((await parent.c.post(`/api/kids/${kid.id}/goals/${g}/chip-in`, { amountCents: 100 })).body.error.code, 'over_target');
  // no money appeared from nowhere: parent paid exactly 3000, kid's goal holds exactly 3000
  const total = (await parent.c.get('/api/parent/overview')).body;
  assert.equal(total.balanceCents, 2000);
  // someone else's kid, a closed goal, and not enough money
  const stranger = await H.newParent('Other');
  assert.equal((await stranger.c.post(`/api/kids/${kid.id}/goals/${g}/chip-in`, { amountCents: 100 })).status, 404);
  const empty = await family(0);
  const g2 = (await empty.kid.c.post('/api/kid/goals', { name: 'X', emoji: '🎁', targetCents: 500 })).body.id;
  const broke = await empty.parent.c.post(`/api/kids/${empty.kid.id}/goals/${g2}/chip-in`, { amountCents: 500 });
  assert.equal(broke.body.error.code, 'insufficient_funds');
  await kid.c.post(`/api/kid/goals/${g}/purchase`, {});
  assert.equal((await parent.c.post(`/api/kids/${kid.id}/goals/${g}/chip-in`, { amountCents: 100 })).body.error.code, 'goal_closed');
});

test('a co-parent can chip in and the owner hears about it', async () => {
  const { parent, kid } = await family(5000);
  const invite = (await parent.c.post('/api/family/invites')).body;
  const { Client } = await import('./helpers.js');
  const co = new Client(H.base);
  assert.equal((await co.post('/api/auth/register', { name: 'Dad', email: `d${Math.random().toString(36).slice(2)}@example.com`, password: 'correct-horse-battery', timezone: 'UTC', inviteCode: invite.code })).status, 200);
  const g = (await kid.c.post('/api/kid/goals', { name: 'Kite', emoji: '🎯', targetCents: 2000 })).body.id;
  assert.equal((await co.post(`/api/kids/${kid.id}/goals/${g}/chip-in`, { amountCents: 500 })).status, 200);
  assert.ok((await parent.c.get('/api/notifications')).body.items.some((i) => /Dad chipped in \$5\.00 for Mia/.test(i.title)));
});

test('coming up: allowance days, chores with due dates and goals with dates, in order, for the right people', async () => {
  const { parent, kid } = await family();
  await parent.c.put(`/api/kids/${kid.id}/controls`, { allowance: { cents: 500, freq: 'weekly', day: 5, active: true } }); // Fridays
  await parent.c.post('/api/chores', { kidId: kid.id, title: 'Dishes', emoji: '🍽️', rewardCents: 200, repeat: 'once', dueDate: '2026-10-14' });
  await parent.c.post('/api/chores', { kidId: kid.id, title: 'Daily tidy', emoji: '🧹', rewardCents: 100, repeat: 'daily' });
  await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 8000, targetDate: '2026-10-20' });
  const up = (await parent.c.get('/api/upcoming?days=14')).body;
  assert.equal(up.today, '2026-10-12');
  assert.deepEqual(up.events.map((e) => [e.date, e.kind]), [['2026-10-14', 'chore'], ['2026-10-16', 'allowance'], ['2026-10-20', 'goal'], ['2026-10-23', 'allowance']]);
  assert.equal(up.events[0].amountCents, 200);
  assert.equal(up.events[2].amountCents, 8000);
  assert.equal(up.events.every((e) => e.kidName === 'Mia'), true);
  const mine = (await kid.c.get('/api/kid/upcoming?days=14')).body;
  assert.equal(mine.events.length, 4);
  // overdue chores show up flagged, finished ones don't
  H.advance(3 * DAY);
  await H.relogin(parent, kid);
  const later = (await parent.c.get('/api/upcoming?days=7')).body;
  const dishes = later.events.find((e) => e.kind === 'chore');
  assert.equal(dishes.overdue, true);
  assert.equal(dishes.date, '2026-10-14');
  const claim = await kid.c.post(`/api/kid/chores/${dishes.choreId}/claim`, {});
  assert.equal(claim.status, 200);
  assert.equal((await parent.c.get('/api/upcoming?days=7')).body.events.some((e) => e.kind === 'chore'), false, 'waiting for a parent, so nothing left to do');
  // someone else's family sees none of it, and a silly window falls back to a month
  const stranger = await H.newParent('Other');
  assert.deepEqual((await stranger.c.get('/api/upcoming')).body.events, []);
  assert.equal((await parent.c.get('/api/upcoming?days=9999')).body.days, 30);
});

test('job offers: a kid offers, a parent accepts (it becomes a chore) or declines, and every limit holds', async () => {
  const { parent, kid } = await family();
  const offer = (extra = {}) => kid.c.post('/api/kid/offers', { title: 'Wash the car', emoji: '🚗', rewardCents: 500, note: 'I can do it Saturday', ...extra });
  assert.equal((await offer({ rewardCents: 5 })).status, 400);
  assert.equal((await offer({ rewardCents: 999999 })).status, 400);
  assert.equal((await offer({ emoji: '💣' })).status, 400);
  assert.equal((await offer({ title: '' })).status, 400);
  const a = await offer();
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.ok((await parent.c.get('/api/notifications')).body.items.some((i) => /Mia offered to “Wash the car” for \$5\.00/.test(i.title)));
  assert.equal((await parent.c.get('/api/me')).body.pending, 1, 'it counts toward the badge');
  assert.equal((await parent.c.get('/api/parent/overview')).body.pendingOffers.length, 1);

  const ok = await parent.c.post(`/api/offers/${a.body.id}/accept`, { rewardCents: 600, dueDate: '2026-10-18' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const chores = (await kid.c.get('/api/kid/chores')).body;
  const made = (chores.chores ?? chores.items ?? chores).find((c) => c.title === 'Wash the car');
  assert.equal(made.rewardCents, 600);
  assert.equal(made.dueDate, '2026-10-18');
  assert.equal((await parent.c.post(`/api/offers/${a.body.id}/accept`, {})).status, 409, 'answered once');
  assert.equal((await kid.c.del(`/api/kid/offers/${a.body.id}`)).status, 404, 'too late to take back');

  const b = await offer({ title: 'Walk the dog' });
  assert.equal((await parent.c.post(`/api/offers/${b.body.id}/decline`, { note: 'Next week?' })).status, 200);
  assert.ok((await kid.c.get('/api/notifications')).body.items.some((i) => /said not this time to “Walk the dog”/.test(i.title)));
  const seen = (await kid.c.get('/api/kid/offers')).body.items;
  assert.deepEqual(seen.map((o) => o.status).sort(), ['accepted', 'declined']);

  // at most a few waiting, and a kid can take one back
  const ids = [];
  for (let i = 0; i < MAX_PENDING_OFFERS; i++) ids.push((await offer({ title: `Job ${i}` })).body.id);
  assert.equal((await offer({ title: 'One too many' })).body.error.code, 'limit');
  assert.equal((await kid.c.del(`/api/kid/offers/${ids[0]}`)).status, 200);
  assert.equal((await offer({ title: 'Now there is room' })).status, 200);

  // another family can't see or answer these
  const stranger = await H.newParent('Other');
  assert.equal((await stranger.c.post(`/api/offers/${ids[1]}/accept`, {})).status, 404);
  assert.equal((await stranger.c.get('/api/offers')).body.pending.length, 0);
  assert.equal((await kid.c.get('/api/offers')).status, 403);
});

test('accepting an offer when the kid already has the most chores is refused cleanly and the offer stays open', async () => {
  const { parent, kid } = await family();
  for (let i = 0; i < 30; i++) assert.equal((await parent.c.post('/api/chores', { kidId: kid.id, title: `C${i}`, emoji: '🧹', rewardCents: 100, repeat: 'daily' })).status, 200, `chore ${i}`);
  const o = await kid.c.post('/api/kid/offers', { title: 'Extra', emoji: '🧹', rewardCents: 100 });
  const r = await parent.c.post(`/api/offers/${o.body.id}/accept`, {});
  assert.equal(r.status, 400);
  assert.equal((await parent.c.get('/api/offers')).body.pending.length, 1, 'still waiting');
});

test('deleting a kid or the family removes their offers, and the export includes goal dates and offers', async () => {
  const { parent, kid } = await family();
  await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 8000, targetDate: '2026-11-09' });
  await kid.c.post('/api/kid/offers', { title: 'Wash the car', emoji: '🚗', rewardCents: 500 });
  const exp = (await parent.c.get('/api/export.json')).body;
  assert.equal(exp.kids[0].goals[0].targetDate, '2026-11-09');
  assert.equal(exp.kids[0].choreOffers[0].title, 'Wash the car');
  assert.equal((await parent.c.del(`/api/kids/${kid.id}`, { password: parent.password })).status, 200);
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM chore_offers WHERE kid_id = ?', [kid.id])).n, 0);
});
