import { h } from '../../dom.js';
import { api } from '../../api.js';
import { defineView } from '../../view.js';
import { emptyState } from '../../ui.js';
import { requestItem, requestHistoryRow, choreClaimItem, approveAllButton } from './parts.js';
import { offerItem, offerHistoryRow } from './offers.js';

export const requestsView = defineView({
  title: 'Requests',
  autoRefresh: true,
  load: async () => {
    const [requests, chores, offers] = await Promise.all([api.get('/requests'), api.get('/chores'), api.get('/offers')]);
    return { items: requests.items, claims: chores.claims, today: chores.today, offers };
  },
  render: ({ items, claims, today, offers }, { refresh }) => {
    const pending = items.filter((r) => r.status === 'pending');
    const past = items.filter((r) => r.status !== 'pending');
    const soft = () => refresh({ silent: true });
    return h(
      'div',
      { class: 'stack-lg' },
      h('header', { class: 'page-head', style: { marginBottom: '0' } }, h('div', null, h('h1', null, 'Requests'), h('p', null, 'When your kids ask for money, it shows up here.'))),
      offers.pending.length ? h('section', null, h('div', { class: 'section-head' }, h('h2', null, 'Job offers')), h('div', { class: 'card card-flush' }, offers.pending.map((o) => offerItem(o, { today, onDone: soft })))) : null,
      claims.length ? h('section', null, h('div', { class: 'section-head' }, h('h2', null, 'Chores to check'), approveAllButton(claims, { onDone: soft })), h('div', { class: 'card card-flush' }, claims.map((c) => choreClaimItem(c, { onDone: soft })))) : null,
      h('section', null,
        h('div', { class: 'section-head' }, h('h2', null, 'Money requests')),
        pending.length
          ? h('div', { class: 'card card-flush' }, pending.map((r) => requestItem(r, { onDone: soft })))
          : h('div', { class: 'card' }, emptyState({ emoji: '🎈', title: claims.length || offers.pending.length ? 'No money requests' : 'All caught up', text: claims.length || offers.pending.length ? 'Just the things above.' : 'No one is waiting on you right now.' }))),
      offers.recent.length ? h('section', null, h('div', { class: 'section-head' }, h('h2', null, 'Recent job offers')), h('div', { class: 'card card-flush' }, offers.recent.map(offerHistoryRow))) : null,
      past.length ? h('section', null, h('div', { class: 'section-head' }, h('h2', null, 'Earlier')), h('div', { class: 'card card-flush' }, past.map(requestHistoryRow))) : null,
    );
  },
});
