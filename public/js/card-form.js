import { h, setBusy } from './dom.js';
import { icon } from './icons.js';
import { api } from './api.js';
import { toast } from './ui.js';
import { modeNote } from './plan.js';
import { state } from './shell.js';

// Stripe's own card form is loaded from Stripe and drawn inside Stripe's frame: the card number is typed into THEIR page,
// not ours, and goes straight to them. We only receive an id afterwards and ask the server to check it with Stripe.
let stripeScript;
function loadStripe() {
  stripeScript ??= new Promise((resolve, reject) => {
    if (window.Stripe) return resolve(window.Stripe);
    const s = Object.assign(document.createElement('script'), { src: 'https://js.stripe.com/v3/', async: true });
    s.onload = () => (window.Stripe ? resolve(window.Stripe) : reject(new Error('The secure card form did not start.')));
    s.onerror = () => {
      stripeScript = null;
      reject(new Error("Couldn't load the secure card form. Check your connection and try again."));
    };
    document.head.appendChild(s);
  });
  return stripeScript;
}

const dark = () => document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && window.matchMedia('(prefers-color-scheme: dark)').matches);

/**
 * Collects a card for a real-money account. In demo mode it offers two pretend cards instead; with Stripe it shows
 * Stripe's secure form. Calls onSaved(card) once the server has confirmed the card with the provider.
 */
export function cardForm({ onSaved, submitLabel = 'Save card' }) {
  const root = h('div', { class: 'stack card-form' });
  const note = modeNote(state.config);
  let setup = null;

  const fail = (message, retry) =>
    root.replaceChildren(
      h('div', { class: 'form-error', role: 'alert' }, icon('info', 18), h('span', null, message)),
      retry ? h('div', null, h('button', { class: 'btn', type: 'button', onClick: start }, 'Try again')) : null,
    );

  async function saveWithServer() {
    const r = await api.post('/payments/card/confirm', { setupIntentId: setup.setupIntentId });
    toast('Card saved', { emoji: '💳' });
    await onSaved?.(r.card);
  }

  function demo() {
    const pick = (scenario, title, sub) => {
      const b = h('button', { class: 'demo-card', type: 'button' }, h('span', { class: 'e', 'aria-hidden': 'true' }, '💳'), h('div', null, h('b', null, title), h('span', null, sub)));
      b.addEventListener('click', async () => {
        setBusy(b, true);
        try {
          await api.post('/payments/card/demo-confirm', { setupIntentId: setup.setupIntentId, scenario });
          await saveWithServer();
        } catch (err) {
          setBusy(b, false);
          toast(err.message, { tone: 'error' });
        }
      });
      return b;
    };
    root.replaceChildren(
      h('p', { class: 'text-2' }, 'Pick a pretend card. Nothing real is charged and no card number is typed or stored.'),
      h('div', { class: 'stack-sm' }, pick('visa', 'Visa •• 4242', 'Always works'), pick('declined', 'Visa •• 0002', 'Always declined (to see what that looks like)')),
    );
  }

  async function stripeForm() {
    root.replaceChildren(h('p', { class: 'muted' }, 'Loading the secure card form…'));
    let Stripe;
    try {
      Stripe = await loadStripe();
    } catch (err) {
      return fail(err.message, true);
    }
    const stripe = Stripe(setup.publishableKey);
    const elements = stripe.elements({ clientSecret: setup.clientSecret, appearance: { theme: dark() ? 'night' : 'stripe', variables: { colorPrimary: '#4f3df5', borderRadius: '12px' } } });
    const mount = h('div', { class: 'stripe-mount' });
    const error = h('div', { class: 'form-error', role: 'alert', hidden: true });
    const save = h('button', { class: 'btn btn-primary btn-lg', type: 'submit' }, icon('lock', 17), submitLabel);
    const form = h('form', { class: 'stack', novalidate: true }, error, mount, save, h('p', { class: 'tiny muted' }, 'Your card details go straight to Stripe. Nestly never sees or stores your card number.'));
    root.replaceChildren(form);
    elements.create('payment', { layout: 'tabs' }).mount(mount);
    let savedWithStripe = false; // once Stripe has the card, a retry only has to tell our server (asking Stripe again would error)
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      error.hidden = true;
      setBusy(save, true);
      try {
        if (!savedWithStripe) {
          const { error: stripeError } = await stripe.confirmSetup({ elements, redirect: 'if_required', confirmParams: { return_url: `${location.origin}/#/funding` } });
          if (stripeError) throw new Error(stripeError.message || 'That card could not be saved.');
          savedWithStripe = true;
        }
        await saveWithServer();
      } catch (err) {
        error.replaceChildren(icon('info', 18), h('span', null, err.message));
        error.hidden = false;
      } finally {
        setBusy(save, false);
      }
    });
  }

  async function start() {
    root.replaceChildren(h('p', { class: 'muted' }, 'Getting ready…'));
    try {
      setup = await api.post('/payments/card/setup');
    } catch (err) {
      return fail(err.message, err.status !== 429 && err.status !== 503);
    }
    if (setup.provider === 'demo') return demo();
    try {
      await stripeForm();
    } catch (err) {
      fail(err.message || 'The secure card form did not start.', true);
    }
  }

  start();
  return h('div', { class: 'stack' }, note ? h('div', { class: 'banner' }, icon('info', 20), h('div', null, note)) : null, root);
}
