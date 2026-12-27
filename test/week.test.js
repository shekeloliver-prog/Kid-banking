import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { LESSONS } from '../server/lib/lessons.js';
import { highlightsFor } from '../server/lib/recap.js';
import { ymdDate } from '../server/lib/util.js';
import { makeHarness, DAY } from './helpers.js';

let H;
before(async () => {
  H = await makeHarness();
});
after(() => H.close());
beforeEach(async () => {
  H.setNow('2026-10-14T12:00:00Z'); // a Wednesday
  for (const l of Object.values(H.app.limiters)) await l.clear();
});

const right = (key) => LESSONS.find((l) => l.key === key).questions.map((q) => q.answer);
const pass = (kid, key) => kid.c.post(`/api/kid/learn/${key}`, { answers: right(key) });
const titles = async (who) => (await who.c.get('/api/notifications')).body.items.map((n) => n.title);

async function family(extra = {}) {
  const parent = await H.newParent('Sam', extra);
  const kid = await H.newKid(parent, 'Mia');
  await H.fund(parent, 50000);
  return { parent, kid };
}
async function doChore(parent, kid, title, cents) {
  const chore = (await parent.c.post('/api/chores', { kidId: kid.id, title, emoji: '🍽️', rewardCents: cents, repeat: 'once' })).body.id;
  const claim = (await kid.c.post(`/api/kid/chores/${chore}/claim`)).body.id;
  assert.equal((await parent.c.post(`/api/chore-claims/${claim}/approve`, {})).status, 200);
}

// ───────────────────────── recaps ─────────────────────────

test('the recap adds up a kid’s week and sets it beside the week before', async () => {
  const { parent, kid } = await family();
  H.setNow('2026-10-07T12:00:00Z'); // last week's Wednesday
  await H.relogin(parent, kid);
  await doChore(parent, kid, 'Old chore', 200);
  await pass(kid, 'needs-wants');

  H.setNow('2026-10-14T12:00:00Z');
  await H.relogin(parent, kid);
  await doChore(parent, kid, 'Dishes', 300);
  await parent.c.post(`/api/kids/${kid.id}/send`, { amountCents: 1000, note: 'Gift' });
  await kid.c.post('/api/kid/spend', { amountCents: 200, category: 'food' });
  const goal = (await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 500 })).body.id;
  await kid.c.post(`/api/kid/goals/${goal}/save`, { amountCents: 500 });
  await kid.c.post(`/api/kid/goals/${goal}/purchase`);
  await pass(kid, 'why-save');

  const r = (await parent.c.get('/api/recap')).body;
  assert.deepEqual([r.weekStart, r.weekEnd, r.isCurrent], ['2026-10-12', '2026-10-18', true]);
  const k = r.kids[0];
  assert.equal(k.name, 'Mia');
  assert.deepEqual(
    { c: k.week.choresDone, e: k.week.choreCents, g: k.week.giftCents, s: k.week.spentCents, saved: k.week.savedCents, l: k.week.lessonsPassed },
    { c: 1, e: 300, g: 1000, s: 200, saved: 500, l: 1 },
  );
  assert.deepEqual(k.week.goalsReached, [{ name: 'Bike', emoji: '🚲' }]);
  assert.deepEqual({ c: k.before.choresDone, e: k.before.choreCents, l: k.before.lessonsPassed, s: k.before.spentCents }, { c: 1, e: 200, l: 1, s: 0 });
  assert.deepEqual(r.totals, { choresDone: 1, earnedCents: 1300, spentCents: 200, savedCents: 500, lessonsPassed: 1, goalsReached: 1 });
  assert.ok(r.highlights.includes('Mia finished 1 chore and earned $3.00.'));
  assert.ok(r.highlights.includes('Mia reached a goal: 🚲 Bike!'));
  assert.ok(r.highlights.some((h) => h.startsWith('Mia put $5.00 toward')));
  assert.ok(k.level.level >= 1 && k.level.name && k.level.emoji, 'each kid’s level is shown on their recap');

  const last = (await parent.c.get('/api/recap?weeks=1')).body;
  assert.deepEqual([last.weekStart, last.weekEnd, last.isCurrent], ['2026-10-05', '2026-10-11', false]);
  assert.deepEqual({ c: last.kids[0].week.choresDone, e: last.kids[0].week.choreCents, s: last.kids[0].week.spentCents }, { c: 1, e: 200, s: 0 });
});

test('weeks start on Monday in the family’s own time zone', async () => {
  // 23:00 UTC on Sunday the 11th is already Monday the 12th in Auckland, but still Sunday evening in New York.
  const auckland = await family({ timezone: 'Pacific/Auckland' });
  const london = await family({ timezone: 'America/New_York' });
  H.setNow('2026-10-11T23:00:00Z');
  await H.relogin(auckland.parent, auckland.kid, london.parent, london.kid);
  await doChore(auckland.parent, auckland.kid, 'Dishes', 300);
  await doChore(london.parent, london.kid, 'Dishes', 300);
  H.setNow('2026-10-14T12:00:00Z');
  await H.relogin(auckland.parent, london.parent);
  const nz = (await auckland.parent.c.get('/api/recap')).body;
  const uk = (await london.parent.c.get('/api/recap')).body;
  assert.equal(nz.kids[0].week.choresDone, 1, 'Monday morning in Auckland: this week');
  assert.equal(uk.kids[0].week.choresDone, 0, 'still Sunday evening in New York: last week');
  assert.equal((await london.parent.c.get('/api/recap?weeks=1')).body.kids[0].week.choresDone, 1);
});

test('recap checks its input and keeps families apart', async () => {
  const { parent, kid } = await family();
  for (const w of ['9', '-1', 'abc', '1.5']) assert.equal((await parent.c.get(`/api/recap?weeks=${w}`)).status, 400, w);
  assert.equal((await parent.c.get('/api/recap?weeks=8')).status, 200);
  assert.equal((await kid.c.get('/api/recap')).status, 403);
  assert.equal((await parent.c.get('/api/kid/recap')).status, 403);
  const other = await family();
  assert.deepEqual((await other.parent.c.get('/api/recap')).body.kids.map((k) => k.id), [other.kid.id]);
  const quiet = (await other.parent.c.get('/api/recap')).body;
  assert.deepEqual(quiet.highlights, []);
});

test('a kid’s recap speaks to them, and is on their overview too', async () => {
  const { parent, kid } = await family();
  await doChore(parent, kid, 'Dishes', 300);
  const mine = (await kid.c.get('/api/kid/recap')).body;
  assert.equal(mine.week.choresDone, 1);
  assert.deepEqual(mine.highlights, ['You finished 1 chore and earned $3.00.', 'You earned 1 new badge.']);
  assert.deepEqual((await kid.c.get('/api/kid/overview')).body.recap.highlights, mine.highlights);
  assert.deepEqual(highlightsFor('Leo', { choresDone: 2, choreCents: 500, savedCents: 0, goalsReached: [], lessonsPassed: 0, questsDone: 1, badgesEarned: 0 }), ['Leo finished 2 chores and earned $5.00.', 'Leo finished 1 weekly quest.']);
});

test('money put back out of a goal is not counted as saved', async () => {
  const { parent, kid } = await family();
  await parent.c.post(`/api/kids/${kid.id}/send`, { amountCents: 2000 });
  const goal = (await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 5000 })).body.id;
  await kid.c.post(`/api/kid/goals/${goal}/save`, { amountCents: 1000 });
  await kid.c.post(`/api/kid/goals/${goal}/withdraw`, { amountCents: 400 });
  assert.equal((await kid.c.get('/api/kid/recap')).body.week.savedCents, 600);
});

// ───────────────────────── chore due dates ─────────────────────────

const chore = (kidId, extra = {}) => ({ kidId, title: 'Tidy room', emoji: '🛏️', rewardCents: 200, repeat: 'once', ...extra });

test('a one-off chore can have a due date, which is checked', async () => {
  const { parent, kid } = await family();
  assert.equal((await parent.c.post('/api/chores', chore(kid.id, { dueDate: '2026-02-30' }))).status, 400);
  assert.equal((await parent.c.post('/api/chores', chore(kid.id, { dueDate: '10/20/2026' }))).status, 400);
  assert.equal((await parent.c.post('/api/chores', chore(kid.id, { dueDate: '2026-10-13' }))).status, 400, 'in the past');
  assert.equal((await parent.c.post('/api/chores', chore(kid.id, { dueDate: '2026-10-20', repeat: 'daily' }))).status, 400, 'repeating chores have no due date');
  const made = await parent.c.post('/api/chores', chore(kid.id, { dueDate: '2026-10-16' }));
  assert.equal(made.status, 200);
  assert.equal((await parent.c.post('/api/chores', chore(kid.id, { title: 'No date' }))).status, 200);

  const mine = (await kid.c.get('/api/kid/chores')).body.chores;
  assert.deepEqual(mine.map((c) => [c.title, c.dueDate, c.overdue, c.dueToday]), [['Tidy room', '2026-10-16', false, false], ['No date', null, false, false]]);
  assert.equal((await parent.c.get('/api/chores')).body.chores[0].dueDate, '2026-10-16');

  const upd = await parent.c.patch(`/api/chores/${made.body.id}`, chore(kid.id, { dueDate: '2026-10-18' }));
  assert.equal(upd.status, 200);
  assert.equal((await parent.c.get('/api/chores')).body.chores[0].dueDate, '2026-10-18');
  assert.equal((await parent.c.patch(`/api/chores/${made.body.id}`, chore(kid.id, { dueDate: null }))).status, 200);
  assert.equal((await parent.c.get('/api/chores')).body.chores[0].dueDate, null);
  assert.throws(() => ymdDate('2026-13-01'));
});

test('a chore past its due date shows as overdue until it is done', async () => {
  const { parent, kid } = await family();
  const id = (await parent.c.post('/api/chores', chore(kid.id, { dueDate: '2026-10-15' }))).body.id;
  H.setNow('2026-10-15T09:00:00Z');
  await H.relogin(parent, kid);
  assert.deepEqual((await kid.c.get('/api/kid/chores')).body.chores.map((c) => [c.dueToday, c.overdue]), [[true, false]]);
  H.setNow('2026-10-17T09:00:00Z');
  await H.relogin(parent, kid);
  assert.equal((await kid.c.get('/api/kid/chores')).body.chores[0].overdue, true);
  assert.equal((await parent.c.get('/api/chores')).body.chores[0].overdue, true);
  await kid.c.post(`/api/kid/chores/${id}/claim`);
  assert.equal((await kid.c.get('/api/kid/chores')).body.chores[0].overdue, false, 'waiting for the parent is not overdue');
});

test('reminders go out once: the kid on the day, the parent if it slips', async () => {
  const { parent, kid } = await family();
  await parent.c.post('/api/chores', chore(kid.id, { dueDate: '2026-10-15' }));
  await H.app.bank.runScheduled();
  assert.deepEqual((await titles(kid)).filter((t) => t.startsWith('Due today')), [], 'not due yet');

  H.setNow('2026-10-15T08:00:00Z');
  await H.relogin(parent, kid);
  await H.app.bank.runScheduled();
  await H.app.bank.runScheduled();
  assert.deepEqual((await titles(kid)).filter((t) => t.startsWith('Due today')), ['Due today: Tidy room'], 'once, however often the job runs');

  H.setNow('2026-10-16T08:00:00Z');
  await H.relogin(parent, kid);
  await H.app.bank.runScheduled();
  await H.app.bank.runScheduled();
  assert.deepEqual((await titles(parent)).filter((t) => t.includes('hasn’t finished')), ['Mia hasn’t finished “Tidy room” yet']);
  H.setNow('2026-10-20T08:00:00Z');
  await H.relogin(parent, kid);
  await H.app.bank.runScheduled();
  assert.equal((await titles(parent)).filter((t) => t.includes('hasn’t finished')).length, 1, 'no nagging for ever');
});

test('no reminder for a chore that has been done or is waiting for approval; a new due date gets a fresh reminder', async () => {
  const { parent, kid } = await family();
  const done = (await parent.c.post('/api/chores', chore(kid.id, { title: 'Done one', dueDate: '2026-10-15' }))).body.id;
  const waiting = (await parent.c.post('/api/chores', chore(kid.id, { title: 'Waiting', dueDate: '2026-10-15' }))).body.id;
  const moved = (await parent.c.post('/api/chores', chore(kid.id, { title: 'Moved', dueDate: '2026-10-15' }))).body.id;
  const claim = (await kid.c.post(`/api/kid/chores/${done}/claim`)).body.id;
  await parent.c.post(`/api/chore-claims/${claim}/approve`, {});
  await kid.c.post(`/api/kid/chores/${waiting}/claim`);
  H.setNow('2026-10-15T08:00:00Z');
  await H.relogin(parent, kid);
  await H.app.bank.runScheduled();
  assert.deepEqual((await titles(kid)).filter((t) => t.startsWith('Due today')), ['Due today: Moved'], 'only the chore still waiting');

  await parent.c.patch(`/api/chores/${moved}`, chore(kid.id, { title: 'Moved', dueDate: '2026-10-15' }));
  await H.app.bank.runScheduled();
  assert.equal((await titles(kid)).filter((t) => t.startsWith('Due today')).length, 1, 'same date: not reminded again');
  await parent.c.patch(`/api/chores/${moved}`, chore(kid.id, { title: 'Moved', dueDate: '2026-10-16' }));
  H.setNow('2026-10-16T08:00:00Z');
  await H.relogin(parent, kid);
  await H.app.bank.runScheduled();
  assert.equal((await titles(kid)).filter((t) => t.startsWith('Due today')).length, 2, 'the new date gets its own reminder');
});

// ───────────────────────── lessons, second level ─────────────────────────

test('there are twenty-four lessons in three levels, each well-formed, with answers spread over A, B and C', async () => {
  assert.equal(LESSONS.length, 24);
  assert.equal(new Set(LESSONS.map((l) => l.key)).size, 24);
  assert.equal(LESSONS.filter((l) => l.track === 'basics').length, 8);
  assert.equal(LESSONS.filter((l) => l.track === 'next').length, 8);
  assert.equal(LESSONS.filter((l) => l.track === 'pro').length, 8);
  for (const l of LESSONS) {
    assert.ok(l.title && l.emoji && l.blurb && l.learn.length >= 2, l.key);
    assert.equal(l.questions.length, 3, l.key);
    for (const x of l.questions) {
      assert.equal(x.options.length, 3, `${l.key}: ${x.q}`);
      assert.equal(new Set(x.options).size, 3, `${l.key}: options differ`);
      assert.ok(x.answer >= 0 && x.answer < 3 && x.why, l.key);
    }
  }
  const spread = [0, 1, 2].map((i) => LESSONS.flatMap((l) => l.questions).filter((x) => x.answer === i).length);
  assert.ok(spread.every((n) => n >= 18), `answers are spread out: ${spread}`);
});

test('the new lessons list their level, score on the server, and count toward the Money Whiz badge', async () => {
  const { kid } = await family();
  const list = (await kid.c.get('/api/kid/learn')).body;
  assert.equal(list.total, 24);
  assert.deepEqual(['basics', 'next', 'pro'].map((t) => list.lessons.filter((l) => l.track === t).length), [8, 8, 8]);
  const wrong = right('scams').map((a) => (a + 1) % 3);
  assert.equal((await kid.c.post('/api/kid/learn/scams', { answers: wrong })).body.passed, false);
  assert.equal((await pass(kid, 'scams')).body.passed, true);
  const detail = (await kid.c.get('/api/kid/learn/percent')).body;
  assert.ok(!JSON.stringify(detail).includes('answer'));

  for (const l of LESSONS.filter((x) => !['scams', 'taxes'].includes(x.key))) await pass(kid, l.key); // with "scams" above: all but the last
  assert.ok(!(await kid.c.get('/api/kid/overview')).body.badges.find((b) => b.key === 'whiz').earned, 'all but one is not enough');
  await pass(kid, 'taxes');
  assert.ok((await kid.c.get('/api/kid/overview')).body.badges.find((b) => b.key === 'whiz').earned);
});
