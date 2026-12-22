import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { Db, SCHEMA } from '../server/lib/db.js';
import { MIGRATIONS } from '../server/lib/migrations.js';
import { fakeProvider, stripeProvider, paymentsFromEnv, formEncode, PaymentError } from '../server/lib/payments.js';
import { securityHeaders } from '../server/lib/http.js';
import { makeHarness, DAY } from './helpers.js';

let H;
let provider;
before(async () => {
  provider = fakeProvider();
  H = await makeHarness({ payments: provider });
});
after(() => H.close());
beforeEach(async () => {
  H.reset();
  provider.calls.length = 0;
  provider.intents.length = 0;
  Object.assign(provider, { failNextPaymentAfterSuccess: false, failNextPaymentBeforeCreate: false, nextPaymentStatus: null, down: false, hold: null });
  provider.missingCustomers.clear();
  for (const l of Object.values(H.app.limiters)) await l.clear();
});

const realParent = (name = 'Sam') => H.newParent(name, { plan: 'real', agree: true });
async function addCard(p, scenario = 'visa') {
  const setup = await p.c.post('/api/payments/card/setup');
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  assert.equal((await p.c.post('/api/payments/card/demo-confirm', { setupIntentId: setup.body.setupIntentId, scenario })).status, 200);
  const done = await p.c.post('/api/payments/card/confirm', { setupIntentId: setup.body.setupIntentId });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return done.body.card;
}
const charge = (p, amountCents, extra = {}) => p.c.post('/api/payments/charge', { amountCents, ...extra });
const balance = async (p) => (await p.c.get('/api/parent/overview')).body.balanceCents;

// ───────────────────────── account types ─────────────────────────

test('accounts are free practice accounts unless real money is chosen, and the choice is validated', async () => {
  const free = await H.newParent('Free');
  assert.equal(free.user.plan, 'practice');
  assert.equal(free.user.needsCard, false);
  assert.equal((await free.c.get('/api/me')).body.user.plan, 'practice');
  const bad = await H.client().post('/api/auth/register', { name: 'X', email: 'x@example.com', password: 'correct-horse-battery', plan: 'gold' });
  assert.equal(bad.status, 400);

  const real = await realParent();
  assert.equal(real.user.plan, 'real');
  assert.equal(real.user.needsCard, true);
});

test('real-money sign-up needs the explanation to be accepted', async () => {
  const r = await H.client().post('/api/auth/register', { name: 'X', email: 'agree@example.com', password: 'correct-horse-battery', plan: 'real' });
  assert.equal(r.status, 400);
  assert.match(r.body.error.message, /understand/);
  assert.equal((await H.app.db.get("SELECT COUNT(*) AS n FROM users WHERE email = 'agree@example.com'")).n, 0);
});

test('the server reports whether real-money accounts are available, and what the limits are', async () => {
  const cfg = (await H.client().get('/api/config')).body;
  assert.deepEqual(cfg.payments, { available: true, provider: 'demo', mode: 'demo' });
  assert.equal(cfg.limits.minChargeCents, 500);
  assert.equal(cfg.limits.maxChargeCents, 100_000);
  assert.equal(cfg.limits.dailyCapCents, 200_000);
});

test('without a payment provider, real-money sign-up is refused and nothing is created', async () => {
  const bare = await makeHarness(); // no provider
  try {
    const cfg = (await bare.client().get('/api/config')).body;
    assert.equal(cfg.payments.available, false);
    const r = await bare.client().post('/api/auth/register', { name: 'X', email: 'none@example.com', password: 'correct-horse-battery', plan: 'real', agree: true });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'payments_unavailable');
    assert.equal((await bare.app.db.get('SELECT COUNT(*) AS n FROM users')).n, 0);
    const free = await bare.newParent();
    assert.equal(free.user.plan, 'practice');
  } finally {
    await bare.close();
  }
});

// ───────────────────────── card required ─────────────────────────

test('a real-money account can do nothing but add a card until it has one', async () => {
  const p = await realParent();
  const blocked = await p.c.get('/api/parent/overview');
  assert.equal(blocked.status, 402);
  assert.equal(blocked.body.error.code, 'card_required');
  assert.equal((await p.c.post('/api/kids', { name: 'Mia', username: 'mia_blocked', password: '123456', avatar: '🦊', color: 'blue' })).status, 402);
  assert.equal((await p.c.get('/api/me')).status, 200, 'still signed in');
  assert.equal((await p.c.get('/api/payments')).status, 200);

  await addCard(p);
  assert.equal((await p.c.get('/api/parent/overview')).status, 200);
  assert.equal((await p.c.get('/api/me')).body.user.needsCard, false);
});

test("a real-money family's kids wait for their parent's card, and free families are never asked", async () => {
  const p = await realParent();
  await addCard(p);
  const kid = await H.newKid(p);
  assert.equal((await kid.c.get('/api/kid/overview')).status, 200);
  assert.equal((await kid.c.get('/api/me')).body.user.plan, 'real');

  await H.app.db.run('DELETE FROM payment_methods WHERE parent_id = ?', [p.user.id]); // as if the card had never been saved
  const waiting = await kid.c.get('/api/kid/overview');
  assert.equal(waiting.status, 402);
  assert.match(waiting.body.error.message, /parent/);
  assert.equal((await kid.c.get('/api/me')).body.user.needsCard, true);

  const free = await H.newParent('Free');
  assert.equal((await free.c.get('/api/parent/overview')).status, 200);
});

// ───────────────────────── saving a card ─────────────────────────

test('saving a card: the server asks the provider, only believes a finished setup, and keeps just the safe details', async () => {
  const p = await realParent();
  const setup = (await p.c.post('/api/payments/card/setup')).body;
  assert.equal(setup.provider, 'demo');
  assert.ok(setup.setupIntentId && setup.clientSecret);

  const early = await p.c.post('/api/payments/card/confirm', { setupIntentId: setup.setupIntentId });
  assert.equal(early.status, 400, 'nothing was saved with the provider yet');
  assert.equal(early.body.error.code, 'card_not_saved');
  assert.equal((await p.c.post('/api/payments/card/confirm', { setupIntentId: 'seti_demo_nope' })).status, 400);
  assert.equal((await p.c.post('/api/payments/card/confirm', {})).status, 400);

  await p.c.post('/api/payments/card/demo-confirm', { setupIntentId: setup.setupIntentId, scenario: 'visa' });
  const saved = (await p.c.post('/api/payments/card/confirm', { setupIntentId: setup.setupIntentId })).body.card;
  assert.deepEqual({ brand: saved.brand, last4: saved.last4, isDefault: saved.isDefault }, { brand: 'visa', last4: '4242', isDefault: true });
  const again = (await p.c.post('/api/payments/card/confirm', { setupIntentId: setup.setupIntentId })).body.card;
  assert.equal(again.id, saved.id, 'confirming twice does not duplicate the card');

  const row = await H.app.db.get('SELECT * FROM payment_methods WHERE id = ?', [saved.id]);
  assert.deepEqual(Object.keys(row).sort(), ['brand', 'created_at', 'exp_month', 'exp_year', 'id', 'is_default', 'last4', 'parent_id', 'provider_ref']);
  assert.equal((await p.c.get('/api/payments')).body.cards.length, 1);
});

test("one account can't claim another account's card setup, and practice accounts can't use cards at all", async () => {
  const a = await realParent('A');
  const b = await realParent('B');
  const setupA = (await a.c.post('/api/payments/card/setup')).body;
  await b.c.post('/api/payments/card/setup'); // B has a customer of their own
  await a.c.post('/api/payments/card/demo-confirm', { setupIntentId: setupA.setupIntentId, scenario: 'visa' });
  const steal = await b.c.post('/api/payments/card/confirm', { setupIntentId: setupA.setupIntentId });
  assert.equal(steal.status, 403);
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM payment_methods WHERE parent_id IN (?, ?)', [a.user.id, b.user.id])).n, 0);

  const free = await H.newParent('Free');
  for (const r of [await free.c.post('/api/payments/card/setup'), await charge(free, 1000)]) {
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'practice_account');
  }
  const kid = await H.newKid(free);
  assert.equal((await kid.c.get('/api/payments')).status, 403, 'kids have no access to payments');
});

test('card setups and charges are rate limited per account', async () => {
  const p = await realParent();
  for (let i = 0; i < 12; i++) assert.equal((await p.c.post('/api/payments/card/setup')).status, 200);
  const over = await p.c.post('/api/payments/card/setup');
  assert.equal(over.status, 429);
  assert.equal((await charge(p, 1000)).status, 429, 'charging shares the same budget');
});

// ───────────────────────── charging ─────────────────────────

test('a card top-up credits the balance once, appears in the ledger with the card, and the books balance', async () => {
  const p = await realParent();
  await addCard(p);
  const r = await charge(p, 2500);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.payment.status, 'succeeded');
  assert.equal(r.body.payment.card, 'Visa •• 4242');
  assert.equal(r.body.balanceCents, 2500);
  assert.equal(await balance(p), 2500);

  const act = (await p.c.get('/api/activity')).body.items[0];
  assert.deepEqual({ kind: act.kind, amount: act.amountCents, note: act.note }, { kind: 'deposit', amount: 2500, note: 'Card Visa •• 4242' });
  assert.ok((await p.c.get('/api/notifications')).body.items.some((n) => n.title === '$25.00 added'));
  assert.equal((await p.c.get('/api/payments')).body.payments.length, 1);
  assert.equal(provider.calls.length, 1);
  assert.match(provider.calls[0].idempotencyKey, /^nestly-/);
  await H.assertLedgerBalanced();
});

test('top-up amounts are checked, a card must exist, and practice money is not available to real-money accounts', async () => {
  const p = await realParent();
  await addCard(p);
  for (const bad of [0, 499, 100_001, 12.5, '1000', null, undefined, -500]) assert.equal((await charge(p, bad)).status, 400, String(bad));
  assert.equal((await charge(p, 1000, { cardId: 999999 })).status, 404);
  assert.equal(await balance(p), 0);
  const free = (await p.c.post('/api/parent/funds', { amountCents: 1000 }));
  assert.equal(free.status, 403);
  assert.equal(free.body.error.code, 'use_card');

  const practice = await H.newParent('Free');
  assert.equal((await practice.c.post('/api/parent/funds', { amountCents: 1000 })).status, 200, 'free accounts still get practice funds');
});

test("someone else's card cannot be charged", async () => {
  const a = await realParent('A');
  const b = await realParent('B');
  const cardB = await addCard(b);
  await addCard(a);
  assert.equal((await charge(a, 1000, { cardId: cardB.id })).status, 404);
  assert.equal(await balance(a), 0);
});

test('a declined card fails cleanly: nothing is credited and the next try is not blocked', async () => {
  const p = await realParent();
  await addCard(p);
  const bad = await addCard(p, 'declined');
  const declined = await charge(p, 1000, { cardId: bad.id });
  assert.equal(declined.status, 402);
  assert.equal(declined.body.error.code, 'card_declined');
  assert.equal(await balance(p), 0);
  const hist = (await p.c.get('/api/payments')).body.payments;
  assert.deepEqual({ status: hist[0].status, card: hist[0].card }, { status: 'failed', card: 'Visa •• 0002' });
  assert.equal((await charge(p, 1000)).status, 200, 'the default card still works');
  assert.equal(await balance(p), 1000);
  await H.assertLedgerBalanced();
});

test('if we never hear back from the provider, the payment is settled later without charging or crediting twice', async () => {
  const p = await realParent();
  await addCard(p);
  provider.failNextPaymentAfterSuccess = true;
  const unknown = await charge(p, 4000);
  assert.equal(unknown.status, 502);
  assert.equal(unknown.body.error.code, 'payment_unknown');
  assert.equal(await balance(p), 0, 'not credited until we know');
  assert.equal((await H.app.db.get('SELECT status FROM payments WHERE parent_id = ?', [p.user.id])).status, 'pending');
  assert.equal((await charge(p, 1000)).status, 409, 'no second payment while one is unconfirmed');

  H.advance(30_000);
  const hist = (await p.c.get('/api/payments')).body.payments; // listing settles anything left over
  assert.equal(hist[0].status, 'succeeded');
  assert.equal(await balance(p), 4000);
  assert.equal(provider.calls.length, 1, 'the retry looked the payment up instead of charging again');
  assert.equal(provider.intents.length, 1, 'the card was charged exactly once');

  await p.c.get('/api/payments');
  await p.c.get('/api/payments');
  assert.equal(await balance(p), 4000, 'settling again never credits again');
  assert.equal((await H.app.db.get("SELECT COUNT(*) AS n FROM transactions WHERE kind = 'deposit' AND user_id = ?", [p.user.id])).n, 1, 'exactly one deposit');
  await H.assertLedgerBalanced();
});

test('two simultaneous top-ups cannot both go through', async () => {
  const p = await realParent();
  await addCard(p);
  let release;
  provider.hold = new Promise((r) => (release = r)); // keep the first payment in flight while the others arrive
  const inFlight = [charge(p, 1000), charge(p, 1000), charge(p, 1000)];
  await new Promise((r) => setTimeout(r, 300));
  release();
  provider.hold = null;
  const results = await Promise.all(inFlight);
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 409));
  assert.equal(await balance(p), 1000);
});

test('there is a daily limit on top-ups, and it resets after 24 hours', async () => {
  const p = await realParent();
  await addCard(p);
  assert.equal((await charge(p, 100_000)).status, 200);
  assert.equal((await charge(p, 100_000)).status, 200);
  const over = await charge(p, 500);
  assert.equal(over.status, 400);
  assert.equal(over.body.error.code, 'daily_limit');
  assert.equal(await balance(p), 200_000);
  H.advance(DAY + 1000);
  await H.relogin(p);
  assert.equal((await charge(p, 500)).status, 200);
});

test('a payment whose reply was lost is found at the provider even after its idempotency key has expired — never charged twice', async () => {
  const p = await realParent();
  await addCard(p);
  provider.failNextPaymentAfterSuccess = true;
  assert.equal((await charge(p, 5000)).status, 502);
  provider.forgetIdempotencyKeys(); // what Stripe does after 24 hours
  H.advance(25 * 60 * 60 * 1000);
  const hist = (await p.c.get('/api/payments')).body.payments;
  assert.equal(hist[0].status, 'succeeded');
  assert.equal(provider.intents.length, 1, 'no second charge was made');
  assert.equal(await balance(p), 5000, 'credited once for the one charge');
  await H.assertLedgerBalanced();
});

test('a payment that never reached the provider is given up on safely, and does not block the next one for ever', async () => {
  const p = await realParent();
  await addCard(p);
  provider.failNextPaymentBeforeCreate = true; // a 5xx the provider saves against our key
  assert.equal((await charge(p, 2000)).status, 502);
  H.advance(30_000);
  assert.equal((await p.c.get('/api/payments')).body.payments[0].status, 'pending', 'still unconfirmed: retrying the same key just replays the failure');
  assert.equal((await charge(p, 2000)).status, 409);
  assert.equal(provider.intents.length, 0);

  H.advance(11 * 60 * 1000);
  const hist = (await p.c.get('/api/payments')).body.payments;
  assert.equal(hist[0].status, 'failed');
  assert.match(hist[0].failure, /nothing was charged/);
  assert.equal(await balance(p), 0);
  assert.equal((await charge(p, 2000)).status, 200, 'a fresh payment works');
  assert.equal(provider.intents.length, 1);
  assert.equal(await balance(p), 2000);
  await H.assertLedgerBalanced();
});

test('a payment the bank is still deciding on is reported as pending, then settled once it finishes', async () => {
  const p = await realParent();
  await addCard(p);
  provider.nextPaymentStatus = 'processing';
  const r = await charge(p, 3000);
  assert.equal(r.status, 200);
  assert.equal(r.body.payment.status, 'pending', 'the client is told it is not done');
  assert.equal(r.body.balanceCents, 0);
  assert.equal(await balance(p), 0);
  assert.equal((await charge(p, 1000)).status, 409, 'no new payment while one is open');

  provider.completeIntent(provider.intents[0].id);
  H.advance(30_000);
  assert.equal((await p.c.get('/api/payments')).body.payments[0].status, 'succeeded');
  assert.equal(await balance(p), 3000);
  await p.c.get('/api/payments');
  assert.equal(await balance(p), 3000, 'settled once');

  provider.nextPaymentStatus = 'processing';
  await charge(p, 1000);
  provider.completeIntent(provider.intents[1].id, 'canceled');
  H.advance(30_000);
  assert.equal((await p.c.get('/api/payments')).body.payments[0].status, 'failed');
  assert.equal(await balance(p), 3000, 'a payment that falls through credits nothing');
  await H.assertLedgerBalanced();
});

test('when the payment service is down, card setup says so plainly and leaks no provider detail', async () => {
  const p = await realParent();
  provider.down = true;
  const r = await p.c.post('/api/payments/card/setup');
  assert.equal(r.status, 502);
  assert.equal(r.body.error.code, 'payments_unavailable');
  assert.ok(!('detail' in r.body.error));
  assert.equal((await p.c.get('/api/parent/overview')).status, 402, 'still just needs a card');
  provider.down = false;
  assert.equal((await p.c.post('/api/payments/card/setup')).status, 200);
});

test('a stale customer id (e.g. after switching Stripe keys) is replaced instead of breaking card setup', async () => {
  const p = await realParent();
  await addCard(p);
  const old = (await H.app.db.get('SELECT card_customer_id AS c FROM users WHERE id = ?', [p.user.id])).c;
  provider.missingCustomers.add(old);
  const r = await p.c.post('/api/payments/card/setup');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const fresh = (await H.app.db.get('SELECT card_customer_id AS c FROM users WHERE id = ?', [p.user.id])).c;
  assert.notEqual(fresh, old);
});

test('a real-money family can still download its data before adding a card', async () => {
  const p = await realParent();
  const r = await p.c.get('/api/export.json');
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.raw).parent.plan, 'real');
  assert.ok(!/Practice money only/.test(r.raw));
});

test('card top-ups are labelled as card top-ups in activity and in the export', async () => {
  const p = await realParent();
  await addCard(p);
  await charge(p, 1500);
  const row = (await p.c.get('/api/activity')).body.items[0];
  assert.equal(row.note, 'Card Visa •• 4242');
  const csv = (await p.c.get('/api/export.csv')).raw;
  assert.ok(/Added funds/.test(csv) && !/practice/i.test(csv));
});

// ───────────────────────── managing cards ─────────────────────────

test('cards: the last one cannot be removed, defaults move sensibly, and payment history keeps its card name', async () => {
  const p = await realParent();
  const first = await addCard(p);
  const only = await p.c.del(`/api/payments/cards/${first.id}`);
  assert.equal(only.status, 409);
  assert.equal(only.body.error.code, 'last_card');

  const second = await addCard(p);
  assert.equal(second.isDefault, false);
  assert.equal((await charge(p, 1000)).status, 200);
  await p.c.post(`/api/payments/cards/${second.id}/default`);
  assert.deepEqual((await p.c.get('/api/payments')).body.cards.map((c) => [c.id, c.isDefault]), [[second.id, true], [first.id, false]]);

  assert.equal((await p.c.del(`/api/payments/cards/${second.id}`)).status, 200, 'the default can go once another remains');
  const left = (await p.c.get('/api/payments')).body.cards;
  assert.deepEqual(left.map((c) => [c.id, c.isDefault]), [[first.id, true]], 'the remaining card becomes the default');
  assert.equal((await p.c.get('/api/payments')).body.payments[0].card, 'Visa •• 4242', 'old payments still say which card they used');

  const other = await realParent('Other');
  assert.equal((await other.c.del(`/api/payments/cards/${first.id}`)).status, 404);
  assert.equal((await other.c.post(`/api/payments/cards/${first.id}/default`)).status, 404);
});

test("a card can't be removed while a payment on it is unconfirmed", async () => {
  const p = await realParent();
  const first = await addCard(p);
  await addCard(p);
  provider.failNextPaymentAfterSuccess = true;
  await charge(p, 1000, { cardId: first.id });
  const r = await p.c.del(`/api/payments/cards/${first.id}`);
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'card_busy');
});

// ───────────────────────── data ─────────────────────────

test('the data download lists cards and payments without any provider ids, and deleting the account removes them all', async () => {
  const p = await realParent();
  await addCard(p);
  await charge(p, 3000);
  const stranger = await realParent('Stranger');
  await addCard(stranger);

  const res = await p.c.get('/api/export.json');
  const data = JSON.parse(res.raw);
  assert.equal(data.parent.plan, 'real');
  assert.deepEqual(data.cards.map((c) => [c.brand, c.last4]), [['visa', '4242']]);
  assert.deepEqual(data.cardPayments.map((x) => [x.card, x.amountCents, x.status]), [['Visa •• 4242', 3000, 'succeeded']]);
  assert.ok(!/pm_|cus_|pi_|seti_|nestly-/.test(res.raw), 'no provider ids or idempotency keys in the export');

  assert.equal((await p.c.del('/api/me', { password: p.password })).status, 200);
  for (const table of ['payment_methods', 'payments']) {
    assert.equal((await H.app.db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE parent_id = ?`, [p.user.id])).n, 0, table);
  }
  assert.equal((await H.app.db.get('SELECT COUNT(*) AS n FROM payment_methods WHERE parent_id = ?', [stranger.user.id])).n, 1, "another family's card is untouched");
  await H.assertLedgerBalanced();
});

// ───────────────────────── Stripe client (stubbed network) ─────────────────────────

function stubStripe(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return { ok: next.status < 400, status: next.status, json: async () => next.body };
  };
  return { fetchImpl, calls };
}
const stripe = (responses) => {
  const stub = stubStripe(responses);
  return { ...stub, provider: stripeProvider({ secretKey: 'sk_test_abc', publishableKey: 'pk_test_abc', fetchImpl: stub.fetchImpl }) };
};

test('Stripe client sends the right requests', async () => {
  const s = stripe([
    { status: 200, body: { id: 'cus_123456' } },
    { status: 200, body: { id: 'seti_123456', client_secret: 'seti_123456_secret_x' } },
    { status: 200, body: { id: 'seti_123456', status: 'succeeded', customer: 'cus_123456', payment_method: { id: 'pm_123456', card: { brand: 'visa', last4: '4242', exp_month: 4, exp_year: 2030 } } } },
    { status: 200, body: { id: 'pi_123456', status: 'succeeded' } },
  ]);
  assert.equal(s.provider.mode, 'test');
  assert.deepEqual(await s.provider.createCustomer({ email: 'a@b.co', name: 'Sam & Co', parentId: 7 }), { id: 'cus_123456' });
  assert.deepEqual(await s.provider.createSetupIntent({ customerId: 'cus_123456' }), { id: 'seti_123456', clientSecret: 'seti_123456_secret_x' });
  const si = await s.provider.retrieveSetupIntent('seti_123456');
  assert.deepEqual(si, { id: 'seti_123456', status: 'succeeded', customerId: 'cus_123456', paymentMethod: { id: 'pm_123456', brand: 'visa', last4: '4242', expMonth: 4, expYear: 2030 } });
  assert.deepEqual(await s.provider.createPayment({ customerId: 'cus_123456', paymentMethodId: 'pm_123456', amountCents: 2500, description: 'Nestly top-up', idempotencyKey: 'nestly-abc', metadata: { nestly_payment_id: 9 } }), { id: 'pi_123456', status: 'succeeded' });

  const [cust, seti, get, pay] = s.calls;
  for (const c of s.calls) assert.equal(c.headers.Authorization, 'Bearer sk_test_abc');
  assert.equal(cust.url, 'https://api.stripe.com/v1/customers');
  assert.equal(cust.method, 'POST');
  assert.equal(cust.headers['Content-Type'], 'application/x-www-form-urlencoded');
  const custBody = new URLSearchParams(cust.body);
  assert.deepEqual([custBody.get('email'), custBody.get('name'), custBody.get('metadata[nestly_parent_id]')], ['a@b.co', 'Sam & Co', '7']);
  const setiBody = new URLSearchParams(seti.body);
  assert.deepEqual([setiBody.get('customer'), setiBody.get('usage'), setiBody.getAll('payment_method_types[]')], ['cus_123456', 'off_session', ['card']]);
  assert.equal(get.method, 'GET');
  assert.equal(get.body, undefined);
  assert.equal(get.url, 'https://api.stripe.com/v1/setup_intents/seti_123456?expand%5B%5D=payment_method');
  const payBody = new URLSearchParams(pay.body);
  assert.deepEqual(
    ['amount', 'currency', 'customer', 'payment_method', 'off_session', 'confirm', 'metadata[nestly_payment_id]'].map((k) => payBody.get(k)),
    ['2500', 'usd', 'cus_123456', 'pm_123456', 'true', 'true', '9'],
  );
  assert.equal(pay.headers['Idempotency-Key'], 'nestly-abc');
  assert.equal(cust.headers['Idempotency-Key'], undefined);
});

test('Stripe client can look a payment up again, by id or by our own id in its metadata', async () => {
  const s = stripe([
    { status: 200, body: { id: 'pi_aaaaaa', status: 'processing' } },
    { status: 200, body: { data: [{ id: 'pi_other1', amount: 2500, status: 'succeeded', metadata: { nestly_payment_id: '8' } }, { id: 'pi_mine11', amount: 2500, status: 'succeeded', metadata: { nestly_payment_id: '9' } }] } },
    { status: 200, body: { data: [] } },
  ]);
  assert.deepEqual(await s.provider.retrievePayment('pi_aaaaaa'), { id: 'pi_aaaaaa', status: 'processing' });
  assert.deepEqual(await s.provider.findPayment({ customerId: 'cus_123456', paymentId: 9, amountCents: 2500, sinceMs: 1_760_000_000_000 }), { id: 'pi_mine11', status: 'succeeded' });
  const url = new URL(s.calls[1].url);
  assert.equal(url.pathname, '/v1/payment_intents');
  assert.deepEqual([url.searchParams.get('customer'), url.searchParams.get('limit'), url.searchParams.get('created[gte]')], ['cus_123456', '100', '1760000000']);
  assert.equal(await s.provider.findPayment({ customerId: 'cus_123456', paymentId: 9, amountCents: 2500, sinceMs: 0 }), null);
  await assert.rejects(stripe([]).provider.retrievePayment('../x'), (e) => e.kind === 'invalid');
});

test('Stripe client treats "that key is still being processed" as try-again-later, not as a failure', async () => {
  const s = stripe([{ status: 409, body: { error: { type: 'invalid_request_error', code: 'idempotency_key_in_use', message: 'x' } } }]);
  await assert.rejects(
    s.provider.createPayment({ customerId: 'cus_123456', paymentMethodId: 'pm_123456', amountCents: 1000, description: 'x', idempotencyKey: 'k', metadata: {} }),
    (e) => e instanceof PaymentError && e.kind === 'unavailable',
  );
});

test('Stripe client turns failures into the right kind of error', async () => {
  const pay = (s) => s.provider.createPayment({ customerId: 'cus_123456', paymentMethodId: 'pm_123456', amountCents: 1000, description: 'x', idempotencyKey: 'k', metadata: {} });
  const kind = async (promise) => promise.then(() => 'ok', (e) => (e instanceof PaymentError ? `${e.kind}:${e.message}` : `other:${e.message}`));

  assert.equal(await kind(pay(stripe([{ status: 402, body: { error: { type: 'card_error', code: 'card_declined', message: 'Your card has insufficient funds.' } } }]))), 'declined:Your card has insufficient funds.');
  assert.match(await kind(pay(stripe([{ status: 402, body: { error: { type: 'card_error', code: 'authentication_required', message: 'x' } } }]))), /^declined:Your bank wants extra verification/);
  assert.equal((await kind(pay(stripe([{ status: 500, body: {} }])))).split(':')[0], 'unavailable');
  assert.equal((await kind(pay(stripe([{ status: 429, body: {} }])))).split(':')[0], 'unavailable');
  assert.equal((await kind(pay(stripe([new Error('socket hang up')])))).split(':')[0], 'unavailable');
  assert.equal((await kind(pay(stripe([{ status: 400, body: { error: { type: 'invalid_request_error', code: 'parameter_missing', message: 'secret details' } } }])))), 'invalid:The payment service rejected the request.', "Stripe's own wording is not passed on");

  const withIntent = stripe([{ status: 402, body: { error: { type: 'card_error', code: 'card_declined', message: 'Declined.', payment_intent: { id: 'pi_dangling1' } } } }, { status: 200, body: {} }]);
  assert.equal((await kind(pay(withIntent))).split(':')[0], 'declined');
  assert.equal(withIntent.calls.at(-1).url, 'https://api.stripe.com/v1/payment_intents/pi_dangling1/cancel', 'the half-made payment is cancelled');

  const guarded = stripe([]);
  assert.equal((await kind(guarded.provider.retrieveSetupIntent('../customers/cus_1'))).split(':')[0], 'invalid');
  assert.equal(guarded.calls.length, 0, 'ids are validated before anything is sent');
});

test('form encoding handles nesting, lists and odd characters', () => {
  assert.equal(formEncode({ a: 1, b: { c: 'x y', d: [1, 2] }, skip: undefined, nil: null }).toString(), 'a=1&b%5Bc%5D=x+y&b%5Bd%5D%5B%5D=1&b%5Bd%5D%5B%5D=2');
});

// ───────────────────────── configuration ─────────────────────────

test('the payment provider comes from the environment, and live keys need an explicit opt-in', () => {
  const warnings = [];
  const log = { warn: (m) => warnings.push(m) };
  const pick = (env) => paymentsFromEnv(env, log);

  assert.equal(pick({}), null);
  assert.equal(pick({ PAYMENTS_PROVIDER: 'demo' }).name, 'demo');
  const test = pick({ STRIPE_SECRET_KEY: 'sk_test_abc', STRIPE_PUBLISHABLE_KEY: 'pk_test_abc' });
  assert.deepEqual([test.name, test.mode, test.publishableKey], ['stripe', 'test', 'pk_test_abc']);

  const before = warnings.length;
  assert.equal(pick({ STRIPE_SECRET_KEY: 'sk_live_abc', STRIPE_PUBLISHABLE_KEY: 'pk_live_abc' }), null, 'live without opt-in');
  assert.match(warnings.at(-1), /ALLOW_LIVE_PAYMENTS/);
  assert.equal(pick({ STRIPE_SECRET_KEY: 'sk_live_abc', STRIPE_PUBLISHABLE_KEY: 'pk_live_abc', ALLOW_LIVE_PAYMENTS: 'no' }), null);
  assert.equal(pick({ STRIPE_SECRET_KEY: 'sk_live_abc', STRIPE_PUBLISHABLE_KEY: 'pk_live_abc', ALLOW_LIVE_PAYMENTS: 'yes' }).mode, 'live');
  assert.equal(pick({ STRIPE_SECRET_KEY: 'sk_test_abc' }), null, 'needs the publishable key too');
  assert.equal(pick({ STRIPE_SECRET_KEY: 'sk_test_abc', STRIPE_PUBLISHABLE_KEY: 'pk_live_abc' }), null, 'mixed modes');
  assert.equal(pick({ STRIPE_SECRET_KEY: 'whsec_nope', STRIPE_PUBLISHABLE_KEY: 'pk_test_abc' }), null);
  assert.ok(warnings.length > before);
  assert.ok(!warnings.some((w) => /sk_(live|test)_abc/.test(w)), 'keys are never logged');
});

test('the page may only reach Stripe when Stripe is the provider', async () => {
  const plain = securityHeaders()['Content-Security-Policy'];
  assert.ok(!/stripe/.test(plain));
  assert.match(plain, /frame-src 'none'/);
  const withStripe = securityHeaders({ stripe: true })['Content-Security-Policy'];
  assert.match(withStripe, /script-src 'self' https:\/\/js\.stripe\.com/);
  assert.match(withStripe, /connect-src 'self' https:\/\/api\.stripe\.com/);
  assert.match(withStripe, /frame-src https:\/\/js\.stripe\.com .*https:\/\/hooks\.stripe\.com/);
  assert.ok(!/unsafe-inline|unsafe-eval|(^|\s)\*(\s|;|$)/.test(withStripe), 'no blanket wildcards, only Stripe subdomains');
  assert.ok(!/https:\/\/\*\.(?!js\.stripe\.com|stripe\.com)/.test(withStripe));

  const live = await makeHarness({ payments: stripeProvider({ secretKey: 'sk_test_abc', publishableKey: 'pk_test_abc', fetchImpl: async () => { throw new Error('no network in tests'); } }) });
  try {
    assert.match((await live.client().get('/api/health')).headers.get('content-security-policy'), /js\.stripe\.com/);
    assert.ok(!/stripe/.test((await H.client().get('/api/health')).headers.get('content-security-policy')));
  } finally {
    await live.close();
  }
});

// ───────────────────────── migrations ─────────────────────────

test("on Vercel the page's own policy comes from vercel.json, so it must allow Stripe exactly like the server's", () => {
  const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const csp = vercel.headers.flatMap((h) => h.headers).find((h) => h.key === 'Content-Security-Policy').value;
  assert.equal(csp, securityHeaders({ stripe: true })['Content-Security-Policy']);
});

test('a version-3 database (as deployed before accounts) upgrades to the latest version and every account stays a practice account', async () => {
  const file = `file:${join(mkdtempSync(join(tmpdir(), 'nestly-v3-')), 'v3.db')}`;
  const legacy = createClient({ url: file });
  await legacy.executeMultiple(SCHEMA);
  await legacy.execute('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  for (const m of MIGRATIONS.filter((x) => x.version <= 3)) {
    for (const sql of m.statements) await legacy.execute(sql);
    await legacy.execute({ sql: 'INSERT INTO schema_migrations VALUES (?, ?, ?)', args: [m.version, m.name, '2026-10-01T00:00:00Z'] });
  }
  await legacy.execute("INSERT INTO users (role, name, email, password_hash, balance_cents, created_at) VALUES ('parent', 'Old', 'old@example.com', 'x', 4200, '2026-01-01T00:00:00Z')");
  legacy.close();

  for (let round = 0; round < 2; round++) {
    const db = new Db(createClient({ url: file }));
    await db.ensureReady();
    assert.deepEqual((await db.all('SELECT version FROM schema_migrations ORDER BY version')).map((r) => r.version), MIGRATIONS.map((m) => m.version));
    const u = await db.get('SELECT plan, card_customer_id, balance_cents FROM users');
    assert.deepEqual(u, { plan: 'practice', card_customer_id: null, balance_cents: 4200 });
    for (const t of ['payment_methods', 'payments']) assert.ok(await db.get('SELECT 1 AS x FROM sqlite_master WHERE name = ?', [t]), t);
    await db.close();
  }
});

test("a co-parent joins a real-money family: it is the family's account type, a card is never missing for them, and they can never add or charge cards", async () => {
  const owner = await realParent('Mum');
  // a real-money family has to finish its card first, so nobody can be invited before that
  assert.equal((await owner.c.post('/api/family/invites')).status, 402);
  await addCard(owner);
  const invite = (await owner.c.post('/api/family/invites')).body;
  const { Client } = await import('./helpers.js');
  const co = new Client(H.base);
  const reg = await co.post('/api/auth/register', { name: 'Dad', email: `dad-${Math.random().toString(36).slice(2)}@example.com`, password: 'correct-horse-battery', timezone: 'UTC', inviteCode: invite.code });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.equal(reg.body.user.plan, 'real', "the family's account type, not a choice");
  assert.equal(reg.body.user.isOwner, false);
  assert.equal(reg.body.user.needsCard, false);
  assert.equal((await co.get('/api/parent/overview')).status, 200);
  assert.equal((await co.post('/api/payments/card/setup')).status, 403, 'a co-parent cannot add a card');
  assert.equal((await co.post('/api/payments/charge', { amountCents: 1000 })).status, 403, 'a co-parent never charges the card');
  assert.equal((await co.post('/api/parent/funds', { amountCents: 1000 })).status, 403, 'and there is no practice-money shortcut');
});
