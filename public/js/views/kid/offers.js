import { h, setBusy } from '../../dom.js';
import { icon } from '../../icons.js';
import { api } from '../../api.js';
import { pill, toast, formModal, textField, moneyField, pickerGrid } from '../../ui.js';
import { money, timeAgo, CHORE_EMOJI } from '../../format.js';

export function offerDialog({ kid, onDone }) {
  const title = textField({ label: 'What will you do?', placeholder: 'e.g. Wash the car', maxlength: 40, autofocus: true });
  let emoji = CHORE_EMOJI[0];
  const emojis = pickerGrid({ items: CHORE_EMOJI, value: emoji, className: 'emoji-grid', label: 'Pick an icon', render: (e) => h('button', { class: 'emoji-btn', 'aria-label': e }, e), onPick: (e) => (emoji = e) });
  const price = moneyField({ label: 'How much would you like?', quick: [200, 500, 1000], autofocus: false });
  const note = textField({ label: 'Tell them more (optional)', placeholder: 'e.g. I can do it on Saturday', maxlength: 140 });
  formModal({
    title: 'Offer to do a job',
    subtitle: 'Your parent can say yes, change the price, or say not now.',
    accent: kid.color,
    fields: [title.el, h('div', { class: 'field' }, h('span', { class: 'label' }, 'Pick an icon'), emojis.el), price.el, note.el],
    submitLabel: 'Send my offer',
    onSubmit: async () => {
      const rewardCents = price.getCents();
      if (!(rewardCents >= 25)) throw new Error('Ask for at least $0.25.');
      await api.post('/kid/offers', { title: title.input.value, emoji, rewardCents, note: note.input.value || null });
      toast('Offer sent! Fingers crossed 🤞', { emoji: '🙋' });
      onDone?.();
    },
  });
}

const STATUS = { pending: ['Waiting', 'warn'], accepted: ['Yes! It’s on your list', 'pos'], declined: ['Not this time', 'neg'], cancelled: ['Cancelled', ''] };

/** Your offers: what's waiting, and how the last few turned out. */
export function offersCard(offers, { onChange }) {
  const list = offers.filter((o) => o.status !== 'cancelled').slice(0, 5);
  if (!list.length) return null;
  const cancel = (o) => async (e) => {
    setBusy(e.currentTarget, true);
    try {
      await api.del(`/kid/offers/${o.id}`);
      toast('Offer cancelled');
      onChange();
    } catch (err) {
      toast(err.message, { tone: 'error' });
      onChange();
    }
  };
  return h('section', null,
    h('div', { class: 'section-head' }, h('h2', null, 'My offers')),
    h('div', { class: 'card card-flush' }, list.map((o) =>
      h('div', { class: 'row' },
        h('div', { class: 'row-icon', 'aria-hidden': 'true' }, o.emoji),
        h('div', { class: 'row-main' }, h('div', { class: 'row-title ellipsis' }, o.title), h('div', { class: 'row-sub ellipsis' }, [money(o.rewardCents), o.responseNote ? `“${o.responseNote}”` : timeAgo(o.createdAt)].join(' · '))),
        o.status === 'pending' ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: cancel(o) }, 'Cancel') : null,
        pill(...STATUS[o.status]))))); 
}
void icon;
