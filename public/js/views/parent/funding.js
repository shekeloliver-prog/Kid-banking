import { h, setBusy } from '../../dom.js';
import { icon } from '../../icons.js';
import { api } from '../../api.js';
import { defineView } from '../../view.js';
import { state } from '../../shell.js';
import { money, timeAgo } from '../../format.js';
import { pill, banner, toast, confirmModal, emptyState } from '../../ui.js';
import { isReal, modeNote, cardLabel, cardExpiry } from '../../plan.js';
import { cardForm } from '../../card-form.js';
import { addFundsDialog } from './parts.js';

export const fundingView = defineView({
  title: 'Funding',
  autoRefresh: true,
  load: async () => {
    const overview = await api.get('/parent/overview');
    const owner = state.user.isOwner !== false;
    const payments = isReal(state.user) && owner ? await api.get('/payments') : null;
    return { overview, payments, sharedReal: isReal(state.user) && !owner };
  },
  render: ({ overview: d, payments, sharedReal }, { refresh }) => (sharedReal ? sharedFunding(d) : payments ? realFunding(d, payments, refresh) : practiceFunding(d, refresh)),
});

// ───────────────────────── a co-parent in a real-money family ─────────────────────────

function sharedFunding(d) {
  return h('div', { class: 'stack-lg' },
    header('The family’s balance.'),
    h('section', { class: 'hero-card' }, h('div', { class: 'eyebrow' }, 'Available to send'), h('div', { class: 'hero-amount' }, money(d.balanceCents))),
    h('section', { class: 'card' }, h('h2', { class: 'card-title' }, 'Only the account owner adds money'), h('p', { class: 'text-2', style: { marginTop: '8px' } }, 'Cards and top-ups belong to whoever created the account. You can send money, approve requests and run chores as usual. If the balance runs low, ask them to add money.')));
}

// ───────────────────────── practice accounts ─────────────────────────

function practiceFunding(d, refresh) {
  const real = state.config?.payments?.available;
  return h(
    'div',
    { class: 'stack-lg' },
    header('Where the money in your family bank comes from.'),
    h('section', { class: 'hero-card' },
      h('div', { class: 'eyebrow' }, 'Available to send'),
      h('div', { class: 'hero-amount' }, money(d.balanceCents)),
      h('div', { class: 'cluster' }, h('button', { class: 'btn btn-light', onClick: () => addFundsDialog({ balanceCents: d.balanceCents, onDone: refresh }) }, icon('plus', 18), 'Add practice funds'))),
    h('section', { class: 'card' },
      h('div', { class: 'cluster', style: { marginBottom: '6px' } }, h('h2', { class: 'card-title' }, 'This is a free practice account'), pill('Play money', 'primary', 'sparkle')),
      h('p', { class: 'text-2' }, 'Everything here uses play money, so you can try allowances, limits, chores and goals with no card and no risk.'),
      h('p', { class: 'text-2', style: { marginTop: '10px' } }, real
        ? 'Want to use real money? Real-money accounts are a separate account type that needs a card. Account types can’t be switched, so create a new account with a different email and choose “Real money” when you sign up.'
        : 'Real-money accounts need card payments, which aren’t set up on this site yet.')),
    howItWorks('Add practice funds, or create a real-money account to use a card.'),
  );
}

// ───────────────────────── real-money accounts ─────────────────────────

const STATUS = { succeeded: ['Paid', 'pos'], pending: ['Confirming…', 'warn'], failed: ['Failed', 'neg'] };

function realFunding(d, p, refresh) {
  const note = modeNote(state.config);
  // The card form opens in the page itself, not a dialog: Stripe may need to show a bank-verification frame, and that can't
  // appear above a modal dialog. While it's open the page won't reload itself (data-keep).
  const slot = h('div');
  const openAddCard = () => {
    const close = () => slot.replaceChildren();
    slot.replaceChildren(
      h('section', { class: 'card', 'data-keep': 'true', id: 'add-card' },
        h('div', { class: 'card-head' }, h('div', null, h('h2', { class: 'card-title' }, 'Add a card'), h('p', { class: 'card-sub' }, 'Used to add money to your family bank.')), h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: close }, 'Cancel')),
        cardForm({ onSaved: () => { close(); refresh({ silent: true }); } })),
    );
    slot.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };
  if ((location.hash.split('?')[1] ?? '').includes('add=1')) {
    history.replaceState(null, '', '#/funding'); // asked for by a link: open it once, don't reopen on refresh
    queueMicrotask(openAddCard);
  }
  return h(
    'div',
    { class: 'stack-lg' },
    header('Add money with your card, then send it to your kids.'),
    note ? banner('', 'info', note) : null,
    h('section', { class: 'hero-card' },
      h('div', { class: 'eyebrow' }, 'Available to send'),
      h('div', { class: 'hero-amount' }, money(d.balanceCents)),
      h('div', { class: 'cluster' }, h('button', { class: 'btn btn-light', onClick: () => addFundsDialog({ balanceCents: d.balanceCents, onDone: refresh }) }, icon('plus', 18), 'Add money'))),
    h('section', null,
      h('div', { class: 'section-head' }, h('h2', null, 'Your cards'), h('button', { class: 'btn btn-sm', onClick: openAddCard }, icon('plus', 16), 'Add a card')),
      slot,
      h('div', { class: 'card card-flush' }, p.cards.map((c) => cardRow(c, p.cards.length, refresh)))),
    h('section', null,
      h('div', { class: 'section-head' }, h('h2', null, 'Card payments')),
      p.payments.length
        ? h('div', { class: 'card card-flush' }, p.payments.map((x) => {
            const [label, tone] = STATUS[x.status];
            return h('div', { class: 'row' },
              h('div', { class: 'row-icon', 'aria-hidden': 'true' }, icon('card', 20)),
              h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, `Added from ${x.card}`), h('div', { class: 'row-sub' }, [timeAgo(x.createdAt), x.status === 'failed' ? x.failure : null].filter(Boolean).join(' · '))),
              h('div', { class: 'cluster', style: { gap: '8px', flexWrap: 'nowrap' } }, pill(label, tone), h('div', { class: 'row-amount' }, money(x.amountCents))));
          }))
        : h('div', { class: 'card' }, emptyState({ emoji: '💳', title: 'No payments yet', text: 'Add money with your card and it shows up here.' }))),
    h('section', { class: 'card' },
      h('h2', { class: 'card-title', style: { marginBottom: '10px' } }, 'Good to know'),
      h('ul', { class: 'plain-list' },
        h('li', null, 'Your card details are entered into a secure form from our payment provider. Nestly never sees or stores your card number.'),
        h('li', null, 'Kids’ spending, goals and allowances are recorded inside Nestly. Nestly can’t pay money out to a bank account yet, so only add what you plan to use.'),
        h('li', null, 'Top-ups are limited to protect you: a few dollars to a few hundred dollars at a time, and a daily total.'))),
    howItWorks('Add money with your card.'),
  );
}

function cardRow(c, count, refresh) {
  const makeDefault = h('button', { class: 'btn btn-sm', type: 'button' }, 'Make default');
  makeDefault.addEventListener('click', async () => {
    setBusy(makeDefault, true);
    try {
      await api.post(`/payments/cards/${c.id}/default`);
      refresh({ silent: true });
    } catch (e) {
      toast(e.message, { tone: 'error' });
      setBusy(makeDefault, false);
    }
  });
  const remove = h('button', { class: 'btn btn-sm btn-danger-soft', type: 'button', disabled: count <= 1, title: count <= 1 ? 'A real-money account needs at least one card.' : undefined, 'aria-label': `Remove ${cardLabel(c)}` }, icon('trash', 15));
  remove.addEventListener('click', () =>
    confirmModal({
      title: `Remove ${cardLabel(c)}?`,
      text: 'The card is removed from your Nestly account. Money already added stays in your balance.',
      confirmLabel: 'Remove card',
      onConfirm: async () => {
        await api.del(`/payments/cards/${c.id}`);
        toast('Card removed');
        refresh({ silent: true });
      },
    }),
  );
  return h('div', { class: 'row' },
    h('div', { class: 'row-icon info', 'aria-hidden': 'true' }, icon('card', 20)),
    h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, cardLabel(c), ' ', c.isDefault ? pill('Default', 'pos') : null), h('div', { class: 'row-sub' }, cardExpiry(c) ? `Expires ${cardExpiry(c)}` : 'Saved card')),
    h('div', { class: 'cluster', style: { gap: '8px', flexWrap: 'nowrap' } }, c.isDefault ? null : makeDefault, remove));
}

// ───────────────────────── shared bits ─────────────────────────

const header = (text) => h('header', { class: 'page-head', style: { marginBottom: '0' } }, h('div', null, h('h1', null, 'Funding'), h('p', null, text)));

const howItWorks = (first) =>
  h('section', { class: 'card' },
    h('h2', { class: 'card-title', style: { marginBottom: '14px' } }, 'How money moves in Nestly'),
    h('ol', { class: 'how-list' },
      h('li', null, h('div', null, h('b', null, 'You fund your balance.'), h('div', { class: 'small muted' }, first))),
      h('li', null, h('div', null, h('b', null, 'You decide what kids get.'), h('div', { class: 'small muted' }, 'Send money, set an allowance, or approve their requests.'))),
      h('li', null, h('div', null, h('b', null, 'Kids save and spend within your limits.'), h('div', { class: 'small muted' }, 'Weekly caps and pause controls keep you in charge.')))));
