import { h, setBusy } from '../../dom.js';
import { icon } from '../../icons.js';
import { api } from '../../api.js';
import { avatar, pill, toast, formModal, textField } from '../../ui.js';
import { money, timeAgo, CATEGORY } from '../../format.js';

const catLabel = (c) => CATEGORY[c] ?? { emoji: '✨', label: 'Other' };

/** A kid wants to spend an amount you set as "ask first". Yes records the purchase right now. */
export function approvalItem(a, { onDone }) {
  const yes = h('button', { class: 'btn btn-primary btn-sm' }, icon('check', 16), 'Say yes');
  const no = h('button', { class: 'btn btn-danger-soft btn-sm' }, 'Not now');
  yes.addEventListener('click', async () => {
    setBusy(yes, true);
    try {
      await api.post(`/spend-approvals/${a.id}/approve`, {});
      toast(`${a.kidName} bought it (${money(a.amountCents)})`, { emoji: catLabel(a.category).emoji });
      onDone();
    } catch (e) {
      toast(e.message, { tone: 'error' });
      setBusy(yes, false);
    }
  });
  no.addEventListener('click', () => {
    const note = textField({ label: 'Add a note (optional)', placeholder: 'e.g. Let’s wait until your birthday', maxlength: 140, autofocus: true });
    formModal({
      title: `Not this time?`,
      subtitle: `${a.kidName} · ${money(a.amountCents)} · ${catLabel(a.category).label}`,
      fields: [note.el],
      submitLabel: 'Decline',
      tone: 'danger',
      onSubmit: async () => {
        await api.post(`/spend-approvals/${a.id}/decline`, { note: note.input.value || null });
        toast('Declined');
        onDone();
      },
    });
  });
  const c = catLabel(a.category);
  return h('div', { class: 'request-card', dataset: { color: a.color } },
    avatar({ avatar: a.avatar, color: a.color }, 'md'),
    h('div', { class: 'grow' },
      h('div', { class: 'row-title' }, `${a.kidName} wants to spend `, h('span', { class: 'amount' }, money(a.amountCents))),
      h('div', { class: 'row-sub' }, [`${c.emoji} ${c.label}`, a.note ? `“${a.note}”` : null, timeAgo(a.createdAt)].filter(Boolean).join(' · '))),
    h('div', { class: 'cluster' }, no, yes));
}

export function approvalHistoryRow(a) {
  const yes = a.status === 'approved';
  const c = catLabel(a.category);
  return h('div', { class: 'row' },
    h('div', { class: 'row-icon', 'aria-hidden': 'true' }, c.emoji),
    h('div', { class: 'row-main' }, h('div', { class: 'row-title ellipsis' }, `${a.kidName}: ${a.note || c.label}`), h('div', { class: 'row-sub ellipsis' }, `${money(a.amountCents)} · ${timeAgo(a.decidedAt ?? a.createdAt)}`)),
    pill(yes ? 'Approved' : 'Declined', yes ? 'pos' : 'neg'));
}
