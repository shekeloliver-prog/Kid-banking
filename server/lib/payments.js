// Card payments for "real money" accounts.
//
// What this does and does not do:
//  * Card numbers never touch this server or its database. The browser hands them straight to the payment provider
//    (Stripe's own form); we only ever see an opaque id plus brand, last four digits and expiry.
//  * Charging a card credits the parent's Nestly balance. There is no cash-out or payout to kids' bank accounts:
//    holding and moving customers' real money is regulated and needs a licensed partner (see the README).
//  * Live (real-card) charging is OFF unless the person running the server opts in with ALLOW_LIVE_PAYMENTS=yes.
//    With Stripe test keys, or the built-in demo provider, no real money ever moves.

import { randomUUID } from 'node:crypto';
import { HttpError, money } from './util.js';

export const MIN_CHARGE_CENTS = 500;
export const MAX_CHARGE_CENTS = 50_000;
export const DAILY_CHARGE_CAP_CENTS = 100_000;
export const MAX_CARDS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const PENDING_SETTLE_AFTER_MS = 20_000;

/** kind: 'declined' (the card/bank said no), 'invalid' (we sent something wrong), 'unavailable' (couldn't reach it: outcome unknown). */
export class PaymentError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.kind = kind;
    Object.assign(this, extra);
  }
}

// ───────────────────────── Stripe (REST, no SDK) ─────────────────────────

const STRIPE_API = 'https://api.stripe.com/v1';
const ID = { setup: /^seti_[A-Za-z0-9_]{6,80}$/, method: /^pm_[A-Za-z0-9_]{6,80}$/, customer: /^cus_[A-Za-z0-9_]{6,80}$/ };

/** application/x-www-form-urlencoded the way Stripe wants it: nested keys as a[b], lists as a[]. */
export function formEncode(params, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item) => out.append(`${key}[]`, String(item)));
    else if (typeof v === 'object') formEncode(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

export function stripeProvider({ secretKey, publishableKey, fetchImpl = globalThis.fetch }) {
  const mode = /^(sk|rk)_live_/.test(secretKey) ? 'live' : 'test';

  async function call(method, path, params, { idempotencyKey } = {}) {
    const qs = method === 'GET' && params ? `?${formEncode(params)}` : '';
    let res;
    try {
      res = await fetchImpl(`${STRIPE_API}${path}${qs}`, {
        method,
        headers: {
          Authorization: `Bearer ${secretKey}`,
          ...(method !== 'GET' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: method !== 'GET' && params ? formEncode(params).toString() : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new PaymentError('unavailable', 'The payment service did not answer.');
    }
    const data = await res.json().catch(() => null);
    if (res.ok) return data;
    const e = data?.error ?? {};
    if (res.status >= 500 || res.status === 429) throw new PaymentError('unavailable', 'The payment service is busy.');
    if (e.type === 'card_error') {
      throw new PaymentError('declined', e.code === 'authentication_required' ? 'Your bank wants extra verification for this card. Please try another card.' : (e.message || 'Your card was declined.'), {
        paymentIntentId: e.payment_intent?.id,
      });
    }
    throw new PaymentError('invalid', 'The payment service rejected the request.', { code: e.code });
  }

  const card = (pm) => (pm?.card ? { id: pm.id, brand: pm.card.brand, last4: pm.card.last4, expMonth: pm.card.exp_month, expYear: pm.card.exp_year } : null);

  return {
    name: 'stripe',
    mode,
    publishableKey,
    async createCustomer({ email, name, parentId }) {
      const c = await call('POST', '/customers', { email, name, metadata: { nestly_parent_id: parentId } });
      return { id: c.id };
    },
    async createSetupIntent({ customerId }) {
      const s = await call('POST', '/setup_intents', { customer: customerId, usage: 'off_session', payment_method_types: ['card'] });
      return { id: s.id, clientSecret: s.client_secret };
    },
    async retrieveSetupIntent(id) {
      if (!ID.setup.test(id)) throw new PaymentError('invalid', 'Not a valid setup id.');
      const s = await call('GET', `/setup_intents/${id}`, { expand: ['payment_method'] });
      return { id: s.id, status: s.status, customerId: typeof s.customer === 'string' ? s.customer : s.customer?.id, paymentMethod: card(s.payment_method) };
    },
    async createPayment({ customerId, paymentMethodId, amountCents, description, idempotencyKey, metadata }) {
      try {
        const p = await call(
          'POST',
          '/payment_intents',
          { amount: amountCents, currency: 'usd', customer: customerId, payment_method: paymentMethodId, payment_method_types: ['card'], off_session: true, confirm: true, description, metadata },
          { idempotencyKey },
        );
        return { id: p.id, status: p.status };
      } catch (err) {
        // A declined confirmation can leave an unconfirmed PaymentIntent behind: close it so it can't linger.
        if (err instanceof PaymentError && err.paymentIntentId) await call('POST', `/payment_intents/${err.paymentIntentId}/cancel`, {}).catch(() => {});
        throw err;
      }
    },
    async detachPaymentMethod(id) {
      if (ID.method.test(id)) await call('POST', `/payment_methods/${id}/detach`, {});
    },
    async deleteCustomer(id) {
      if (ID.customer.test(id)) await call('DELETE', `/customers/${id}`);
    },
  };
}

// ───────────────────────── demo provider (no network, no real cards) ─────────────────────────

/**
 * Stands in for Stripe in development, demos and tests. "Cards" are two canned test cards chosen in the UI, so no card
 * digits are ever typed or sent. Charges are idempotent by key, like the real thing.
 */
export function fakeProvider() {
  let n = 0;
  const setups = new Map();
  const methods = new Map();
  const charges = new Map();
  const provider = {
    name: 'demo',
    mode: 'demo',
    publishableKey: null,
    calls: [],
    failNextPaymentAfterSuccess: false,
    hold: null, // tests: a promise that charges wait on, to hold a payment "in flight"
    async createCustomer() {
      return { id: `cus_demo_${++n}` };
    },
    async createSetupIntent({ customerId }) {
      const id = `seti_demo_${++n}`;
      setups.set(id, { customerId, status: 'requires_payment_method', paymentMethod: null });
      return { id, clientSecret: `${id}_secret` };
    },
    async retrieveSetupIntent(id) {
      const s = setups.get(id);
      if (!s) throw new PaymentError('invalid', 'Unknown setup.');
      return { id, status: s.status, customerId: s.customerId, paymentMethod: s.paymentMethod };
    },
    /** What the card form would do in the browser: attach a canned card ('visa' works, 'declined' always declines). */
    completeSetup(id, scenario = 'visa') {
      const s = setups.get(id);
      if (!s) throw new PaymentError('invalid', 'Unknown setup.');
      const pm = { id: `pm_demo_${++n}`, brand: 'visa', last4: scenario === 'declined' ? '0002' : '4242', expMonth: 12, expYear: new Date().getFullYear() + 3 };
      methods.set(pm.id, pm);
      Object.assign(s, { status: 'succeeded', paymentMethod: pm });
      return pm;
    },
    async createPayment({ paymentMethodId, amountCents, idempotencyKey }) {
      provider.calls.push({ paymentMethodId, amountCents, idempotencyKey });
      if (provider.hold) await provider.hold;
      const seen = charges.get(idempotencyKey);
      if (seen) {
        if (seen.error) throw seen.error;
        return seen;
      }
      const pm = methods.get(paymentMethodId);
      if (!pm) throw new PaymentError('invalid', 'Unknown card.');
      if (pm.last4 === '0002') {
        const error = new PaymentError('declined', 'Your card was declined.');
        charges.set(idempotencyKey, { error });
        throw error;
      }
      const result = { id: `pi_demo_${++n}`, status: 'succeeded' };
      charges.set(idempotencyKey, result);
      if (provider.failNextPaymentAfterSuccess) {
        provider.failNextPaymentAfterSuccess = false;
        throw new PaymentError('unavailable', 'The payment service did not answer.'); // charged, but we never heard back
      }
      return result;
    },
    async detachPaymentMethod(id) {
      methods.delete(id);
    },
    async deleteCustomer() {},
  };
  return provider;
}

/**
 * Picks the provider from the environment, or null (real-money accounts then stay unavailable).
 *   STRIPE_SECRET_KEY + STRIPE_PUBLISHABLE_KEY   Stripe. Live keys also need ALLOW_LIVE_PAYMENTS=yes.
 *   PAYMENTS_PROVIDER=demo                        the built-in pretend provider
 */
export function paymentsFromEnv(env = process.env, log = console) {
  const secret = String(env.STRIPE_SECRET_KEY ?? '').trim();
  if (secret) {
    const publishable = String(env.STRIPE_PUBLISHABLE_KEY ?? '').trim();
    const live = /^(sk|rk)_live_/.test(secret);
    if (!/^(sk|rk)_(test|live)_/.test(secret)) log.warn('[payments] STRIPE_SECRET_KEY does not look like a Stripe secret key. Real-money accounts are off.');
    else if (!/^pk_(test|live)_/.test(publishable)) log.warn('[payments] STRIPE_PUBLISHABLE_KEY (pk_test_… or pk_live_…) is missing. Real-money accounts are off.');
    else if (live !== publishable.startsWith('pk_live_')) log.warn('[payments] The Stripe secret and publishable keys are from different modes (test vs live). Real-money accounts are off.');
    else if (live && String(env.ALLOW_LIVE_PAYMENTS ?? '').trim().toLowerCase() !== 'yes') {
      log.warn('[payments] A LIVE Stripe key is set but ALLOW_LIVE_PAYMENTS is not "yes", so real-money accounts are off. Read the README section on going live first.');
    } else return stripeProvider({ secretKey: secret, publishableKey: publishable });
    return null;
  }
  if (String(env.PAYMENTS_PROVIDER ?? '').trim().toLowerCase() === 'demo') return fakeProvider();
  return null;
}

// ───────────────────────── the service ─────────────────────────

export function createPayments(core, provider) {
  const { q, atomic, getUser, post, notify, nowIso, clock, notFound } = core;
  const unavailable = () => new HttpError(503, 'payments_unavailable', 'Card payments are not set up on this server yet.');

  const info = () => (provider ? { available: true, provider: provider.name, mode: provider.mode } : { available: false });

  const cardDto = (c) => ({ id: c.id, brand: c.brand, last4: c.last4, expMonth: c.exp_month, expYear: c.exp_year, isDefault: !!c.is_default, createdAt: c.created_at });
  const label = (c) => `${c.brand[0].toUpperCase()}${c.brand.slice(1)} •• ${c.last4}`;
  const paymentDto = (p) => ({ id: p.id, amountCents: p.amount_cents, status: p.status, card: p.card_label, failure: p.failure, createdAt: p.created_at });

  async function realParent(parentId) {
    if (!provider) throw unavailable();
    const parent = await getUser(parentId);
    if (!parent || parent.role !== 'parent') throw notFound('That account');
    if (parent.plan !== 'real') throw new HttpError(403, 'practice_account', 'This is a free practice account. Real-money accounts are a separate account type.');
    return parent;
  }

  async function ownCard(parentId, cardId) {
    const c = await q('SELECT * FROM payment_methods WHERE id = ? AND parent_id = ?').get(cardId, parentId);
    if (!c) throw notFound('That card');
    return c;
  }

  async function ensureCustomer(parent) {
    if (parent.card_customer_id) return parent.card_customer_id;
    const created = await provider.createCustomer({ email: parent.email, name: parent.name, parentId: parent.id });
    // Two tabs could race here; the first id written wins and the other customer is simply unused.
    await q('UPDATE users SET card_customer_id = ? WHERE id = ? AND card_customer_id IS NULL').run(created.id, parent.id);
    return (await getUser(parent.id)).card_customer_id;
  }

  // ───── cards ─────

  async function startCardSetup(parentId) {
    const parent = await realParent(parentId);
    const count = (await q('SELECT COUNT(*) AS n FROM payment_methods WHERE parent_id = ?').get(parentId)).n;
    if (count >= MAX_CARDS) throw new HttpError(400, 'limit', `You can save up to ${MAX_CARDS} cards. Remove one first.`);
    const customerId = await ensureCustomer(parent);
    const si = await provider.createSetupIntent({ customerId });
    return { setupIntentId: si.id, clientSecret: si.clientSecret, publishableKey: provider.publishableKey, provider: provider.name, mode: provider.mode };
  }

  /** The browser says it saved a card with the provider; we check with the provider ourselves before believing it. */
  async function confirmCardSetup(parentId, setupIntentId) {
    const parent = await realParent(parentId);
    let si;
    try {
      si = await provider.retrieveSetupIntent(String(setupIntentId ?? ''));
    } catch (err) {
      if (err instanceof PaymentError && err.kind === 'invalid') throw new HttpError(400, 'card_not_saved', "That card wasn't saved. Please try again.");
      throw new HttpError(502, 'payments_unavailable', "We couldn't reach the payment service. Please try again in a moment.");
    }
    if (!parent.card_customer_id || si.customerId !== parent.card_customer_id) throw new HttpError(403, 'forbidden', "That card setup doesn't belong to this account.");
    if (si.status !== 'succeeded' || !si.paymentMethod) throw new HttpError(400, 'card_not_saved', "That card wasn't saved. Please check the details and try again.");
    const pm = si.paymentMethod;
    return atomic(async () => {
      const existing = await q('SELECT * FROM payment_methods WHERE provider_ref = ?').get(pm.id);
      if (existing) {
        if (existing.parent_id !== parentId) throw new HttpError(403, 'forbidden', "That card setup doesn't belong to this account.");
        return cardDto(existing);
      }
      const count = (await q('SELECT COUNT(*) AS n FROM payment_methods WHERE parent_id = ?').get(parentId)).n;
      if (count >= MAX_CARDS) throw new HttpError(400, 'limit', `You can save up to ${MAX_CARDS} cards. Remove one first.`);
      const info = await q(
        'INSERT INTO payment_methods (parent_id, provider_ref, brand, last4, exp_month, exp_year, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(parentId, pm.id, String(pm.brand || 'card').toLowerCase(), String(pm.last4), pm.expMonth ?? null, pm.expYear ?? null, count === 0 ? 1 : 0, nowIso());
      await notify(parentId, { icon: '💳', title: 'Card added', body: `${label({ brand: pm.brand || 'card', last4: pm.last4 })} is saved to your account.`, link: '#/funding' });
      return cardDto(await q('SELECT * FROM payment_methods WHERE id = ?').get(Number(info.lastInsertRowid)));
    });
  }

  /** Demo provider only: stands in for typing a card into the provider's form. */
  async function demoCompleteSetup(parentId, setupIntentId, scenario) {
    await realParent(parentId);
    if (provider.name !== 'demo') throw new HttpError(404, 'not_found', 'Not found.');
    if (!['visa', 'declined'].includes(scenario)) throw new HttpError(400, 'invalid', 'Pick one of the demo cards.');
    try {
      provider.completeSetup(String(setupIntentId ?? ''), scenario);
    } catch {
      throw new HttpError(400, 'card_not_saved', "That card wasn't saved. Please try again.");
    }
  }

  async function listCards(parentId) {
    const rows = await q('SELECT * FROM payment_methods WHERE parent_id = ? ORDER BY is_default DESC, id').all(parentId);
    return rows.map(cardDto);
  }

  async function removeCard(parentId, cardId) {
    const parent = await getUser(parentId);
    const card = await ownCard(parentId, cardId);
    await atomic(async () => {
      const cards = await q('SELECT id FROM payment_methods WHERE parent_id = ?').all(parentId);
      if (parent.plan === 'real' && cards.length <= 1) throw new HttpError(409, 'last_card', 'A real-money account needs at least one card on file. Add another card first.');
      if (await q("SELECT 1 AS x FROM payments WHERE payment_method_id = ? AND status = 'pending'").get(cardId)) {
        throw new HttpError(409, 'card_busy', 'A payment with this card is still being confirmed. Try again in a minute.');
      }
      await q('DELETE FROM payment_methods WHERE id = ?').run(cardId);
      if (card.is_default) await q('UPDATE payment_methods SET is_default = 1 WHERE id = (SELECT MIN(id) FROM payment_methods WHERE parent_id = ?)').run(parentId);
    });
    if (provider) await provider.detachPaymentMethod(card.provider_ref).catch(() => {}); // best effort: it's already gone from our side
  }

  async function makeDefaultCard(parentId, cardId) {
    await atomic(async () => {
      await ownCard(parentId, cardId);
      await q('UPDATE payment_methods SET is_default = 0 WHERE parent_id = ?').run(parentId);
      await q('UPDATE payment_methods SET is_default = 1 WHERE id = ?').run(cardId);
    });
  }

  // ───── charging ─────

  async function markFailed(id, why) {
    await q("UPDATE payments SET status = 'failed', failure = ?, settled_at = ? WHERE id = ? AND status = 'pending'").run(why, nowIso(), id);
  }

  /**
   * Asks the provider to charge a pending payment and, if it succeeded, credits the balance — once. The provider call
   * is idempotent on the row's own key, so settling the same row again (after a crash or a timeout) returns the original
   * outcome instead of charging again, and the status flip below makes the credit happen at most once.
   */
  async function settle(id) {
    const row = await q(
      `SELECT p.*, m.provider_ref AS pm_ref, u.card_customer_id FROM payments p
       LEFT JOIN payment_methods m ON m.id = p.payment_method_id JOIN users u ON u.id = p.parent_id
       WHERE p.id = ? AND p.status = 'pending'`,
    ).get(id);
    if (!row) return paymentDto(await q('SELECT * FROM payments WHERE id = ?').get(id));
    if (!row.pm_ref) {
      await markFailed(id, 'The card was removed before the payment finished.');
      throw new HttpError(409, 'card_busy', 'That card is no longer on your account.');
    }
    let result;
    try {
      result = await provider.createPayment({
        customerId: row.card_customer_id,
        paymentMethodId: row.pm_ref,
        amountCents: row.amount_cents,
        description: 'Nestly top-up',
        idempotencyKey: row.idem,
        metadata: { nestly_payment_id: row.id, nestly_parent_id: row.parent_id },
      });
    } catch (err) {
      if (err instanceof PaymentError && err.kind === 'declined') {
        await markFailed(id, err.message);
        throw new HttpError(402, 'card_declined', err.message);
      }
      if (err instanceof PaymentError && err.kind === 'invalid') {
        await markFailed(id, 'The payment could not be processed.');
        throw new HttpError(502, 'payment_failed', 'The payment could not be processed. Nothing was charged.');
      }
      // Couldn't reach the provider: it may or may not have charged. Leave it pending so it can be settled safely.
      throw new HttpError(502, 'payment_unknown', "We couldn't confirm that payment yet. Please don't try again right away. If it went through, it will appear on this page within a minute or two.");
    }
    if (result.status === 'processing') throw new HttpError(202, 'payment_processing', 'Your payment is still processing. It will appear here when it finishes.');
    if (result.status !== 'succeeded') {
      await markFailed(id, 'The bank needs extra verification for this card.');
      throw new HttpError(402, 'card_declined', 'Your bank wants extra verification for this card. Please try another card.');
    }
    return atomic(async () => {
      const done = await q("UPDATE payments SET status = 'succeeded', provider_ref = ?, settled_at = ? WHERE id = ? AND status = 'pending'").run(result.id, nowIso(), id);
      if (done.changes) {
        await post(row.parent_id, { kind: 'deposit', amount: row.amount_cents, note: `Card ${row.card_label}` });
        await notify(row.parent_id, { icon: '💳', title: `${money(row.amount_cents)} added`, body: `Charged to ${row.card_label}.`, link: '#/funding' });
      }
      return paymentDto(await q('SELECT * FROM payments WHERE id = ?').get(id));
    });
  }

  /** Settles payments that were left pending (we crashed, or couldn't hear back). Safe to call any time. */
  async function reconcilePayments(parentId) {
    if (!provider) return;
    const before = new Date(clock().getTime() - PENDING_SETTLE_AFTER_MS).toISOString();
    const rows = await q("SELECT id FROM payments WHERE parent_id = ? AND status = 'pending' AND created_at < ?").all(parentId, before);
    for (const r of rows) await settle(r.id).catch(() => {});
  }

  async function chargeCard(parentId, { amountCents, cardId = null }) {
    await realParent(parentId);
    if (!Number.isSafeInteger(amountCents) || amountCents < MIN_CHARGE_CENTS) throw new HttpError(400, 'invalid', `The smallest top-up is ${money(MIN_CHARGE_CENTS)}.`);
    if (amountCents > MAX_CHARGE_CENTS) throw new HttpError(400, 'invalid', `You can add up to ${money(MAX_CHARGE_CENTS)} at a time.`);
    await reconcilePayments(parentId);
    const payment = await atomic(async () => {
      const card = cardId ? await ownCard(parentId, cardId) : await q('SELECT * FROM payment_methods WHERE parent_id = ? ORDER BY is_default DESC, id LIMIT 1').get(parentId);
      if (!card) throw new HttpError(409, 'no_card', 'Add a card first.');
      if (await q("SELECT 1 AS x FROM payments WHERE parent_id = ? AND status = 'pending'").get(parentId)) {
        throw new HttpError(409, 'payment_in_progress', 'A payment is still being confirmed. Please wait a moment before adding more.');
      }
      const since = new Date(clock().getTime() - DAY_MS).toISOString();
      const used = (await q("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments WHERE parent_id = ? AND status = 'succeeded' AND created_at > ?").get(parentId, since)).s;
      if (used + amountCents > DAILY_CHARGE_CAP_CENTS) {
        throw new HttpError(400, 'daily_limit', `You can add up to ${money(DAILY_CHARGE_CAP_CENTS)} in 24 hours. You've added ${money(used)} so far.`);
      }
      const info = await q('INSERT INTO payments (parent_id, payment_method_id, card_label, amount_cents, idem, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        parentId,
        card.id,
        label(card),
        amountCents,
        `nestly-${randomUUID()}`,
        nowIso(),
      );
      return Number(info.lastInsertRowid);
    });
    return settle(payment);
  }

  async function paymentHistory(parentId, limit = 20) {
    await reconcilePayments(parentId);
    const rows = await q('SELECT * FROM payments WHERE parent_id = ? ORDER BY id DESC LIMIT ?').all(parentId, limit);
    return rows.map(paymentDto);
  }

  /** Best-effort cleanup at the provider after an account is deleted here. */
  async function forgetCustomer(customerId) {
    if (provider && customerId) await provider.deleteCustomer(customerId).catch(() => {});
  }

  return { paymentsInfo: info, startCardSetup, confirmCardSetup, demoCompleteSetup, listCards, removeCard, makeDefaultCard, chargeCard, paymentHistory, reconcilePayments, forgetCustomer };
}
