import { h, setBusy } from '../../dom.js';
import { icon } from '../../icons.js';
import { api } from '../../api.js';
import { avatar, pill, toast, formModal, textField, moneyField } from '../../ui.js';
import { money, timeAgo, localYmd, formatDay } from '../../format.js';

/** A kid offered to do a job for a price. Saying yes can change the price and add a due date, and makes an ordinary chore. */
function acceptDialog(offer, { today, onDone }) {
  const price = moneyField({ label: 'Price', value: offer.rewardCents, quick: [], autofocus: true, hint: offer.rewardCents ? `${offer.kidName} asked for ${money(offer.rewardCents)}.` : undefined });
  const due = h('input', { class: 'input', id: 'offer-due', type: 'date', min: today ?? localYmd(new Date()) });
  formModal({
    title: `Say yes to ${offer.kidName}?`,
    subtitle: `${offer.emoji} ${offer.title}`,
    accent: offer.color,
    fields: [price.el, h('div', { class: 'field' }, h('label', { for: 'offer-due' }, 'Due date (optional)'), due)],
    submitLabel: 'Make it a chore',
    onSubmit: async () => {
      const rewardCents = price.getCents();
      if (!(rewardCents >= 25)) throw new Error('Pick a price of at least $0.25.');
      await api.post(`/offers/${offer.id}/accept`, { rewardCents, dueDate: due.value || null });
      toast(`${offer.kidName} has a new chore`, { emoji: offer.emoji });
      onDone();
    },
  });
}

function declineDialog(offer, { onDone }) {
  const note = textField({ label: 'Add a note (optional)', placeholder: 'e.g. Maybe next week?', maxlength: 140, autofocus: true });
  formModal({
    title: `Not this time?`,
    subtitle: `${offer.kidName} · ${offer.emoji} ${offer.title}`,
    fields: [note.el],
    submitLabel: 'Decline offer',
    tone: 'danger',
    onSubmit: async () => {
      await api.post(`/offers/${offer.id}/decline`, { note: note.input.value || null });
      toast('Offer declined');
      onDone();
    },
  });
}

export function offerItem(offer, { today, onDone }) {
  const yes = h('button', { class: 'btn btn-primary btn-sm' }, icon('check', 16), 'Say yes');
  const no = h('button', { class: 'btn btn-danger-soft btn-sm' }, 'Not now');
  yes.addEventListener('click', () => acceptDialog(offer, { today, onDone }));
  no.addEventListener('click', () => declineDialog(offer, { onDone }));
  return h('div', { class: 'request-card', dataset: { color: offer.color } },
    avatar({ avatar: offer.avatar, color: offer.color }, 'md'),
    h('div', { class: 'grow' },
      h('div', { class: 'row-title' }, `${offer.kidName} offers to ${offer.emoji} ${offer.title} for `, h('span', { class: 'amount' }, money(offer.rewardCents))),
      h('div', { class: 'row-sub' }, [offer.note ? `“${offer.note}”` : null, timeAgo(offer.createdAt)].filter(Boolean).join(' · '))),
    h('div', { class: 'cluster' }, no, yes));
}

export function offerHistoryRow(o) {
  const yes = o.status === 'accepted';
  return h('div', { class: 'row' },
    h('div', { class: 'row-icon', 'aria-hidden': 'true' }, o.emoji),
    h('div', { class: 'row-main' }, h('div', { class: 'row-title ellipsis' }, `${o.kidName}: ${o.title}`), h('div', { class: 'row-sub ellipsis' }, `${money(o.rewardCents)} · ${timeAgo(o.decidedAt ?? o.createdAt)}`)),
    pill(yes ? 'Accepted' : 'Declined', yes ? 'pos' : 'neg'));
}
void setBusy;
void formatDay;
