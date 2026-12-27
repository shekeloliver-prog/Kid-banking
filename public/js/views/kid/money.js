import { h } from '../../dom.js';
import { api } from '../../api.js';
import { defineView } from '../../view.js';
import { money } from '../../format.js';
import { categoryBars, emptyState, segmented } from '../../ui.js';

const RANGES = [[7, '7 days'], [30, '30 days'], [90, '90 days']];

const tile = (emoji, label, value, foot) =>
  h('div', { class: 'card stat' }, h('div', { class: 'label' }, h('span', { 'aria-hidden': 'true' }, emoji), ` ${label}`), h('div', { class: 'value' }, money(value)), foot ? h('div', { class: 'foot' }, foot) : null);

/** "Where my money went": a kid's own look at what came in, what went out and what they put away. */
export function moneyPage() {
  let days = 30;
  return defineView({
    title: 'My money',
    load: () => api.get(`/kid/insights?days=${days}`),
    render: (d, { refresh }) => {
      const e = d.earned;
      const sources = [['🧹', 'Chores', e.choresCents], ['🗓️', 'Allowance', e.allowanceCents], ['🎁', 'From family', e.giftsCents]].filter(([, , c]) => c > 0);
      return h('div', { class: 'stack-lg' },
        h('header', { class: 'page-head', style: { marginBottom: '0' } },
          h('div', null, h('h1', null, 'My money'), h('p', null, `The last ${d.days} days.`)),
          segmented({ label: 'How far back', options: RANGES, get: () => days, set: (v) => { days = v; refresh({ silent: true }); } })),
        h('section', { class: 'grid grid-2 stats' },
          tile('💵', 'Came in', e.totalCents, sources.length ? sources.map(([, label, c]) => `${label} ${money(c)}`).join(' · ') : 'nothing yet'),
          tile('🛍️', 'Went out', d.spentCents, 'spending and giving'),
          tile('🐷', 'Put in goals', Math.max(0, d.savedCents), d.savedCents < 0 ? 'you took more out than you put in' : 'net of anything taken out'),
          tile('💝', 'Given away', d.gaveCents, d.gaveCents ? 'that’s kind' : 'nothing yet')),
        h('section', null,
          h('div', { class: 'section-head' }, h('h2', null, 'Where it went')),
          d.categories.length
            ? h('div', { class: 'card' }, categoryBars(d.categories))
            : h('div', { class: 'card' }, emptyState({ emoji: '🧾', title: 'No spending yet', text: 'When you spend or give, you’ll see where it goes here.' }))));
    },
  });
}
