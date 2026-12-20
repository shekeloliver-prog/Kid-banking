// Builds a demo family with five weeks of history by replaying real operations
// against a moving clock, so balances and ledgers are internally consistent.
//   npm run demo
import { rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb } from './lib/db.js';
import { createBank } from './lib/bank.js';
import { hashPassword } from './lib/auth.js';
import { LESSONS } from './lib/lessons.js';
import { dateInZone, addDays } from './lib/dates.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = join(root, 'data', 'demo.db');
for (const suffix of ['', '-wal', '-shm']) if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix);

const db = openDb({ url: `file:${dbPath}` });
await db.ensureReady();
const realNow = Date.now();
let clockMs = realNow - 36 * 86400000;
const bank = createBank(db, () => new Date(clockMs));

// Small deterministic PRNG so the demo looks the same every time.
let seed = 42;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const parentInfo = await db.run(
  "INSERT INTO users (role, name, email, password_hash, avatar, color, timezone, created_at) VALUES ('parent', 'Sam Rivera', 'demo@nestly.app', ?, '🧑', 'violet', ?, ?)",
  [await hashPassword('nestly-demo'), zone, new Date(clockMs).toISOString()],
);
const parent = await bank.getUser(parentInfo.lastInsertRowid);
const kidHash = await hashPassword('123456');

const mia = await bank.createKid(parent, { name: 'Mia', username: 'mia', passwordHash: kidHash, avatar: '🦄', color: 'pink' });
const leo = await bank.createKid(parent, { name: 'Leo', username: 'leo', passwordHash: kidHash, avatar: '🐼', color: 'teal' });

await bank.addFunds(parent.id, 50000);
await bank.updateControls(parent.id, mia, { weeklyLimitCents: 3000, allowance: { cents: 1000, freq: 'weekly', day: 5, active: true } });
await bank.updateControls(parent.id, leo, { maxRequestCents: 2500, allowance: { cents: 1500, freq: 'monthly', day: 1, active: true } });

const catChore = await bank.createChore(parent.id, mia, { title: 'Feed the cat', emoji: '🐕', rewardCents: 100, repeat: 'daily' });
const trashChore = await bank.createChore(parent.id, mia, { title: 'Take out the trash', emoji: '🗑️', rewardCents: 300, repeat: 'weekly' });
const lawnChore = await bank.createChore(parent.id, leo, { title: 'Mow the lawn', emoji: '🌱', rewardCents: 800, repeat: 'weekly' });
const roomChore = await bank.createChore(parent.id, leo, { title: 'Clean your room', emoji: '🛏️', rewardCents: 500, repeat: 'once' });
await bank.createChore(parent.id, leo, { title: 'Wash the car', emoji: '🚗', rewardCents: 600, repeat: 'once', dueDate: addDays(dateInZone(new Date(realNow), zone), 2) });
const doChore = async (kidId, choreId) => {
  const claimId = await bank.claimChore(kidId, choreId);
  await bank.decideClaim(parent.id, claimId, true, null);
};

await bank.setRules(parent.id, ['Ask before spending more than $20', 'Save a little from every allowance', 'Chores come before screens']);
const passLesson = (kidId, lesson) => bank.submitLesson(kidId, lesson.key, lesson.questions.map((q) => q.answer));

const miaGoal = await bank.createGoal(mia, { name: 'New scooter', emoji: '🛹', targetCents: 6000 });
const miaGoal2 = await bank.createGoal(mia, { name: 'Art supplies', emoji: '🎨', targetCents: 2500 });
const leoGoal = await bank.createGoal(leo, { name: 'Soccer cleats', emoji: '⚽', targetCents: 4500 });

const tick = (ms) => (clockMs += ms);
const attempt = async (fn) => {
  try {
    await fn();
  } catch {
    /* limits and low balances are part of real life */
  }
};

for (let day = 0; day < 36; day++) {
  tick(9 * 3600000);
  await bank.runScheduled(); // allowances
  if (day === 12) await attempt(() => bank.addFunds(parent.id, 30000));
  if (day === 3) await attempt(() => bank.sendMoney(parent.id, mia, 2000, 'Birthday money from Grandma'));
  if (day === 9) await attempt(() => bank.sendMoney(parent.id, leo, 2000, 'Gift from Grandpa'));
  if (day === 15) await attempt(() => bank.sendMoney(parent.id, leo, 1500, 'Helped wash the car'));
  if (day === 28) await attempt(() => bank.sendMoney(parent.id, leo, 1000, 'Cleaned the garage'));
  if (day === 22) await attempt(() => bank.sendMoney(parent.id, mia, 1000, 'Reading challenge reward'));

  tick(4 * 3600000);
  if (rand() < 0.3) await attempt(() => bank.spend(mia, pick([150, 225, 349, 400, 650, 799]), pick(['food', 'toys', 'books', 'fun', 'games']), pick([null, 'With friends', 'After school', null])));
  if (rand() < 0.22) await attempt(() => bank.spend(leo, pick([200, 300, 450, 600, 900]), pick(['food', 'games', 'fun', 'toys']), pick([null, 'Arcade', 'Snack', null])));
  if (day % 9 === 5) {
    await attempt(() => bank.saveToGoal(mia, miaGoal, 500));
    await attempt(() => bank.saveToGoal(leo, leoGoal, 700));
  }
  if (day === 18) await attempt(() => bank.saveToGoal(mia, miaGoal2, 1000));
  if (day % 3 === 1) await attempt(() => doChore(mia, catChore));
  if (day % 7 === 2) await attempt(() => doChore(mia, trashChore));
  if (day % 7 === 4) await attempt(() => doChore(leo, lawnChore));
  if (day === 20) await attempt(() => doChore(leo, roomChore));
  if (day >= 31) await attempt(() => passLesson(mia, LESSONS[day - 31]));
  if (day === 33 || day === 35) await attempt(() => passLesson(leo, LESSONS[day === 33 ? 0 : 1]));
  tick(11 * 3600000);
}

// Encouragement from the parent, one already thanked.
clockMs = realNow - 26 * 3600000;
await bank.sendKudos(parent.id, mia, { emoji: '🏆', message: 'Four lessons in a row. So proud of you!' });
clockMs = realNow - 5 * 3600000;
await bank.sendKudos(parent.id, leo, { emoji: '💪', message: 'Thanks for mowing the lawn without being asked' });
const miaCheer = (await bank.kudosForKid(mia, 1))[0];
await bank.thankKudos(mia, miaCheer.id);

// A few things waiting for the parent today.
clockMs = realNow - 3 * 3600000;
await bank.createRequest(mia, 1200, 'Movie with Priya on Saturday');
clockMs = realNow - 45 * 60000;
await bank.createRequest(leo, 800, 'New pack of trading cards');
await bank.claimChore(mia, catChore).catch(() => {});
await bank.claimChore(leo, lawnChore).catch(() => {});

console.log('Demo family ready → data/demo.db');
await db.close();
