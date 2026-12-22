import { h } from '../../dom.js';
import { api } from '../../api.js';
import { toast, formModal, moneyField, textField, confetti } from '../../ui.js';
import { money, moneyCompact } from '../../format.js';

/** A parent adds their own money straight into a kid's goal. It can't go past what the goal still needs. */
export function chipInDialog({ kid, goal, onDone }) {
  const room = goal.targetCents - goal.savedCents;
  const amount = moneyField({ label: 'How much?', quick: [], autofocus: true });
  const quick = h('div', { class: 'chips' },
    [500, 1000, 2000].filter((c) => c < room).map((c) => h('button', { class: 'chip', type: 'button', onClick: () => amount.set(c) }, moneyCompact(c))),
    h('button', { class: 'chip', type: 'button', onClick: () => amount.set(room) }, `Rest of it (${money(room)})`));
  const note = textField({ label: 'Add a note (optional)', placeholder: 'e.g. Happy birthday!', maxlength: 140 });
  formModal({
    title: `Chip in for ${goal.name}`,
    subtitle: `${kid.name} has ${money(goal.savedCents)} of ${money(goal.targetCents)}. It comes out of your balance and goes straight into the goal.`,
    accent: kid.color,
    fields: [amount.el, quick, note.el],
    submitLabel: 'Chip in',
    onSubmit: async () => {
      const cents = amount.getCents();
      if (!(cents > 0)) throw new Error('Type an amount first.');
      const r = await api.post(`/kids/${kid.id}/goals/${goal.id}/chip-in`, { amountCents: cents, note: note.input.value || null });
      if (r.reached) confetti();
      toast(r.reached ? `${goal.name} is fully funded!` : `Added ${money(cents)} to ${goal.name}`, { emoji: goal.emoji });
      onDone?.();
    },
  });
}
