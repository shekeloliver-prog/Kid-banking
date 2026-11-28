import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { Db, SCHEMA } from '../server/lib/db.js';
import { MIGRATIONS } from '../server/lib/migrations.js';
import { LEVELS, QUESTS, levelFor, weekStartOf } from '../server/lib/progress.js';
import { LESSONS } from '../server/lib/lessons.js';
import { PREMIUM_AVATARS } from '../server/lib/util.js';
import { makeHarness, DAY } from './helpers.js';

let H;
before(async () => {
  H = await makeHarness();
});
after(() => H.close());
beforeEach(async () => {
  H.setNow('2026-10-12T12:00:00Z'); // a Monday, so a whole week of days is available
  for (const l of Object.values(H.app.limiters)) await l.clear();
});

const right = (key) => LESSONS.find((l) => l.key === key).questions.map((q) => q.answer);
const wrong = (key) => right(key).map((a) => (a + 1) % 3);
const pass = (kid, key) => kid.c.post(`/api/kid/learn/${key}`, { answers: right(key) });
const progress = async (kid) => (await kid.c.get('/api/kid/overview')).body.progress;
const titles = async (who) => (await who.c.get('/api/notifications')).body.items.map((n) => n.title);
const setQuests = (kid, keys, week = '2026-10-12') => H.app.db.run('INSERT OR REPLACE INTO quest_weeks (kid_id, week, quests) VALUES (?, ?, ?)', [kid.id, week, JSON.stringify(keys)]);

/** A family whose kid has quests that need several things, so XP assertions aren't thrown off by a random quest finishing early. */
async function family({ quiet = true } = {}) {
  const parent = await H.newParent();
  const kid = await H.newKid(parent);
  await H.fund(parent, 50000);
  if (quiet) await setQuests(kid, ['lessons_2', 'learn_days_3', 'chores_2']);
  return { parent, kid };
}
async function doChore(parent, kid, title = 'Dishes') {
  const chore = (await parent.c.post('/api/chores', { kidId: kid.id, title, emoji: '🍽️', rewardCents: 100, repeat: 'once' })).body.id;
  const claim = (await kid.c.post(`/api/kid/chores/${chore}/claim`)).body.id;
  assert.equal((await parent.c.post(`/api/chore-claims/${claim}/approve`, {})).status, 200);
}

// ───────────────────────── levels ─────────────────────────

test('levels: thresholds, names and progress toward the next one', () => {
  assert.deepEqual(levelFor(0), { level: 1, name: 'Egg', emoji: '🥚', xp: 0, intoLevel: 0, span: 30, next: { level: 2, name: 'Hatchling', emoji: '🐣', xp: 30, xpToGo: 30 } });
  assert.equal(levelFor(29).level, 1);
  assert.equal(levelFor(30).level, 2);
  assert.equal(levelFor(149).level, 3);
  assert.equal(levelFor(150).name, 'Nester');
  const top = levelFor(99999);
  assert.deepEqual([top.level, top.next, top.span], [10, null, 0]);
  assert.ok(LEVELS.every((l, i) => l.level === i + 1 && (i === 0 || l.xp > LEVELS[i - 1].xp)), 'levels are in order with rising XP');
});

test('weeks start on Monday', () => {
  assert.equal(weekStartOf('2026-10-12'), '2026-10-12'); // Monday
  assert.equal(weekStartOf('2026-10-18'), '2026-10-12'); // Sunday
  assert.equal(weekStartOf('2026-10-11'), '2026-10-05');
});

test('XP comes from real actions, and a level-up is announced exactly once', async () => {
  const { parent, kid } = await family();
  const start = await progress(kid);
  assert.deepEqual([start.xp, start.level, start.name], [0, 1, 'Egg']);

  await doChore(parent, kid); // +10 chore, +10 "Helping Hand" badge
  assert.equal((await progress(kid)).xp, 20);
  assert.equal((await progress(kid)).level, 1);
  assert.ok(!(await titles(kid)).some((t) => t.startsWith('Level up')));

  const lesson = (await pass(kid, 'needs-wants')).body; // +15 lesson, +10 "Curious Mind" badge
  assert.equal(lesson.xp, 45);
  assert.deepEqual(lesson.levelUp, { level: 2, name: 'Hatchling', emoji: '🐣' });
  assert.equal((await progress(kid)).level, 2);
  assert.equal((await titles(kid)).filter((t) => t === "Level up! You're a Hatchling").length, 1);

  await progress(kid);
  await progress(kid);
  assert.equal((await titles(kid)).filter((t) => t.startsWith('Level up')).length, 1, 'loading screens never re-announces it');
  assert.equal((await H.app.db.get('SELECT level FROM kid_levels WHERE kid_id = ?', [kid.id])).level, 2);

  const again = (await pass(kid, 'needs-wants')).body;
  assert.equal(again.xp, 45, 'passing the same lesson again earns nothing more');
  assert.equal(again.levelUp, null);
});

test('XP cannot be farmed by starting and cancelling goals, or by failing quizzes', async () => {
  const { kid } = await family();
  for (let i = 0; i < 4; i++) {
    const g = (await kid.c.post('/api/kid/goals', { name: `G${i}`, emoji: '🎯', targetCents: 1000 })).body.id;
    await kid.c.del(`/api/kid/goals/${g}`);
  }
  for (let i = 0; i < 3; i++) await kid.c.post('/api/kid/learn/goals', { answers: wrong('goals') });
  const p = await progress(kid);
  assert.equal(p.xp, 10, 'only the first-ever goal badge counted');
});

// ───────────────────────── quests ─────────────────────────

test('each kid gets three quests a week, and they stay the same all week', async () => {
  const { kid } = await family({ quiet: false });
  const first = (await progress(kid)).quests.map((x) => x.key);
  assert.equal(first.length, 3);
  assert.equal(new Set(first).size, 3);
  assert.ok(first.every((k) => QUESTS.some((x) => x.key === k)));
  H.advance(3 * DAY + 5 * 3600_000); // Thursday
  await H.relogin(kid);
  assert.deepEqual((await progress(kid)).quests.map((x) => x.key), first);
  const p = await progress(kid);
  assert.deepEqual([p.week, p.weekEnds], ['2026-10-12', '2026-10-18']);
  assert.ok(p.quests.every((x) => x.count === 0 && !x.done && x.target >= 1));
});

test('a new week brings new quests, and last week stays done', async () => {
  const { kid } = await family({ quiet: false });
  await setQuests(kid, ['lessons_2', 'perfect_quiz', 'new_goal']);
  await pass(kid, 'needs-wants');
  await pass(kid, 'why-save');
  const xpAfter = (await progress(kid)).xp;
  assert.equal((await progress(kid)).questsDone, 2, 'two lessons and a perfect score');
  H.advance(7 * DAY);
  await H.relogin(kid);
  const next = await progress(kid);
  assert.equal(next.week, '2026-10-19');
  assert.ok(next.quests.every((x) => !x.done));
  assert.equal(next.xp, xpAfter, 'finished quests keep their XP');
});

test('every kind of quest completes from the real action, once, with a notification and its XP', async () => {
  const { parent, kid } = await family({ quiet: false });

  // lessons_2 + perfect_quiz
  await setQuests(kid, ['lessons_2', 'perfect_quiz', 'new_goal']);
  await pass(kid, 'needs-wants');
  let p = await progress(kid);
  assert.deepEqual(p.quests.map((x) => [x.key, x.count, x.done]), [['lessons_2', 1, false], ['perfect_quiz', 1, true], ['new_goal', 0, false]]);
  await pass(kid, 'why-save');
  await kid.c.post('/api/kid/goals', { name: 'Bike', emoji: '🚲', targetCents: 5000 });
  p = await progress(kid);
  assert.equal(p.questsDone, 3);
  const done = (await titles(kid)).filter((t) => t.startsWith('Quest complete'));
  assert.deepEqual(done.sort(), ['Quest complete: Dream big!', 'Quest complete: Learn two lessons!', 'Quest complete: Perfect score!']);
  await progress(kid);
  assert.equal((await titles(kid)).filter((t) => t.startsWith('Quest complete')).length, 3, 'not announced again');
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM quest_done WHERE kid_id = ?', [kid.id])).n, 3);

  // learn_days_3 across three days in one week
  H.advance(7 * DAY);
  await H.relogin(parent, kid);
  await setQuests(kid, ['learn_days_3', 'save_goal', 'chores_2'], '2026-10-19');
  await pass(kid, 'goals');
  H.advance(DAY);
  await H.relogin(parent, kid);
  await pass(kid, 'smart-spend');
  assert.equal((await progress(kid)).quests.find((x) => x.key === 'learn_days_3').count, 2);
  H.advance(DAY);
  await H.relogin(parent, kid);
  await pass(kid, 'earning');
  p = await progress(kid);
  assert.equal(p.quests.find((x) => x.key === 'learn_days_3').done, true);

  // save_goal needs money in a goal; chores_2 needs two approved chores
  await parent.c.post(`/api/kids/${kid.id}/send`, { amountCents: 3000 });
  const goal = (await kid.c.get('/api/kid/overview')).body.goals[0].id;
  await kid.c.post(`/api/kid/goals/${goal}/save`, { amountCents: 500 });
  await doChore(parent, kid, 'One');
  assert.equal((await progress(kid)).quests.find((x) => x.key === 'chores_2').done, false);
  await doChore(parent, kid, 'Two');
  p = await progress(kid);
  assert.deepEqual(p.quests.map((x) => x.done), [true, true, true]);
});

test('quest XP counts toward levels', async () => {
  const { kid } = await family({ quiet: false });
  const before = (await progress(kid)).xp;
  await H.app.db.run('INSERT INTO quest_done (kid_id, week, quest_key, done_at) VALUES (?, ?, ?, ?)', [kid.id, '2026-09-28', 'lessons_2', '2026-09-30T00:00:00Z']);
  assert.equal((await progress(kid)).xp, before + 30);
});

// ───────────────────────── avatars ─────────────────────────

test('extra avatars unlock by level for kids; parents can give any avatar', async () => {
  const { parent, kid } = await family({ quiet: false });
  const locked = await kid.c.patch('/api/kid/profile', { avatar: '🐉', color: 'blue' });
  assert.equal(locked.status, 403);
  assert.equal(locked.body.error.code, 'locked');
  assert.match(locked.body.error.message, /level 4/);
  assert.equal((await kid.c.patch('/api/kid/profile', { avatar: '🦊', color: 'blue' })).status, 200, 'everyday avatars are always free');
  assert.equal((await kid.c.patch('/api/kid/profile', { avatar: '🔥💥', color: 'blue' })).status, 400);

  assert.equal((await parent.c.patch(`/api/kids/${kid.id}`, { name: 'Mia', avatar: '👑', color: 'blue' })).status, 200, 'a parent can pick any');
  assert.equal((await parent.c.get(`/api/kids/${kid.id}`)).body.kid.avatar, '👑');

  // 6 finished quests = 180 XP = level 4
  for (let i = 0; i < 6; i++) await H.app.db.run('INSERT INTO quest_done (kid_id, week, quest_key, done_at) VALUES (?, ?, ?, ?)', [kid.id, `2026-0${i + 1}-01`, 'lessons_2', '2026-01-01T00:00:00Z']);
  const unlocked = await kid.c.patch('/api/kid/profile', { avatar: '🐉', color: 'blue' });
  assert.equal(unlocked.status, 200);
  assert.equal(unlocked.body.user.avatar, '🐉');
  assert.equal((await kid.c.patch('/api/kid/profile', { avatar: '👑', color: 'blue' })).status, 403, 'level 10 is still far away');
  assert.ok(PREMIUM_AVATARS.every(([, need]) => need >= 2 && need <= 10));
});

test('the level-up message says which avatars it unlocked, and kids who already had XP get no surprise fanfare', async () => {
  const { kid } = await family({ quiet: false });
  await progress(kid); // stores level 1
  for (let i = 0; i < 2; i++) await H.app.db.run('INSERT INTO quest_done (kid_id, week, quest_key, done_at) VALUES (?, ?, ?, ?)', [kid.id, `2026-0${i + 1}-01`, 'lessons_2', '2026-01-01T00:00:00Z']);
  await progress(kid); // 60 XP: level 2
  const note = (await kid.c.get('/api/notifications')).body.items.find((n) => n.title.startsWith('Level up'));
  assert.equal(note.title, "Level up! You're a Hatchling");
  assert.match(note.body, /🐢/);
  assert.match(note.body, /🦋/);

  const { kid: veteran } = await family({ quiet: false });
  for (let i = 0; i < 6; i++) await H.app.db.run('INSERT INTO quest_done (kid_id, week, quest_key, done_at) VALUES (?, ?, ?, ?)', [veteran.id, `2026-0${i + 1}-01`, 'lessons_2', '2026-01-01T00:00:00Z']);
  assert.equal((await progress(veteran)).level, 4);
  assert.ok(!(await titles(veteran)).some((t) => t.startsWith('Level up')), 'the first look just records where they already are');
});

// ───────────────────────── where it shows up ─────────────────────────

test('parents see a kid’s level and quests, and the data export and deletion include them', async () => {
  const { parent, kid } = await family();
  await pass(kid, 'needs-wants');
  const detail = (await parent.c.get(`/api/kids/${kid.id}`)).body.progress;
  assert.equal(detail.xp, 25);
  assert.equal(detail.quests.length, 3);

  const exported = JSON.parse((await parent.c.get('/api/export.json')).raw);
  assert.deepEqual(exported.kids[0].progress, { xp: 25, level: 1, levelName: 'Egg', questsCompleted: 0 });

  const other = await family();
  await progress(other.kid);
  assert.equal((await parent.c.del('/api/me', { password: parent.password })).status, 200);
  for (const t of ['kid_levels', 'quest_weeks', 'quest_done']) {
    assert.equal((await H.app.db.get(`SELECT COUNT(*) AS n FROM ${t} WHERE kid_id = ?`, [kid.id])).n, 0, t);
  }
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM kid_levels WHERE kid_id = ?', [other.kid.id])).n, 1, "another family's levels are untouched");
});

// ───────────────────────── migration ─────────────────────────

test('a version-4 database upgrades to the latest and keeps working', async () => {
  const file = `file:${join(mkdtempSync(join(tmpdir(), 'nestly-v4-')), 'v4.db')}`;
  const legacy = createClient({ url: file });
  await legacy.executeMultiple(SCHEMA);
  await legacy.execute('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  for (const m of MIGRATIONS.filter((x) => x.version <= 4)) {
    for (const sql of m.statements) await legacy.execute(sql);
    await legacy.execute({ sql: 'INSERT INTO schema_migrations VALUES (?, ?, ?)', args: [m.version, m.name, '2026-10-01T00:00:00Z'] });
  }
  await legacy.execute("INSERT INTO users (role, name, email, password_hash, created_at) VALUES ('parent', 'Old', 'old@example.com', 'x', '2026-01-01T00:00:00Z')");
  await legacy.execute("INSERT INTO chores (parent_id, kid_id, title, reward_cents, created_at) VALUES (1, 1, 'Old chore', 100, '2026-01-01T00:00:00Z')");
  legacy.close();
  for (let round = 0; round < 2; round++) {
    const db = new Db(createClient({ url: file }));
    await db.ensureReady();
    assert.deepEqual((await db.all('SELECT version FROM schema_migrations ORDER BY version')).map((r) => r.version), MIGRATIONS.map((m) => m.version));
    assert.deepEqual(await db.get('SELECT last_login_at, login_locked FROM users'), { last_login_at: null, login_locked: 0 });
    assert.deepEqual(await db.get('SELECT due_date, reminded_on FROM chores'), { due_date: null, reminded_on: null });
    for (const t of ['kid_levels', 'quest_weeks', 'quest_done', 'totp_secrets', 'recovery_codes', 'login_tickets']) assert.ok(await db.get('SELECT 1 AS x FROM sqlite_master WHERE name = ?', [t]), t);
    await db.close();
  }
});

test('an avatar a parent gave a kid stays theirs, so changing just the colour still works', async () => {
  const { parent, kid } = await family({ quiet: false });
  await parent.c.patch(`/api/kids/${kid.id}`, { name: 'Mia', avatar: '👑', color: 'blue' });
  const colour = await kid.c.patch('/api/kid/profile', { avatar: '👑', color: 'pink' });
  assert.equal(colour.status, 200);
  assert.deepEqual([colour.body.user.avatar, colour.body.user.color], ['👑', 'pink']);
  assert.equal((await kid.c.patch('/api/kid/profile', { avatar: '🔥', color: 'pink' })).status, 403, 'a different locked one is still locked');
  assert.equal((await kid.c.patch('/api/kid/profile', { avatar: '🦊', color: 'pink' })).status, 200, 'and they can always go back to an everyday one');
});

test('a parent looking at a recap or a download does not fix a kid’s quests; the kid’s own first look does', async () => {
  const { parent, kid } = await family({ quiet: false });
  const pinned = async () => (await H.app.db.get('SELECT COUNT(*) AS n FROM quest_weeks WHERE kid_id = ?', [kid.id])).n;
  await parent.c.get('/api/recap');
  await parent.c.get('/api/export.json');
  await parent.c.get(`/api/kids/${kid.id}`);
  assert.equal(await pinned(), 0, 'nothing is decided by the parent looking');

  await parent.c.post('/api/chores', { kidId: kid.id, title: 'Dishes', emoji: '🍽️', rewardCents: 100, repeat: 'once' });
  const mine = (await kid.c.get('/api/kid/overview')).body.progress.quests.map((x) => x.key);
  assert.equal(await pinned(), 1, 'the kid looking fixes the week');
  const seenByParent = (await parent.c.get(`/api/kids/${kid.id}`)).body.progress.quests.map((x) => x.key);
  assert.deepEqual(seenByParent, mine, 'and the parent sees exactly the same quests');
});
