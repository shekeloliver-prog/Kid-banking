import { h, setBusy } from '../../dom.js';
import { api } from '../../api.js';
import { defineView } from '../../view.js';
import { emptyState } from '../../ui.js';
import { timeAgo, dayLabel, timeOnly } from '../../format.js';

function lineRow(e) {
  return h('div', { class: 'row' },
    h('div', { class: 'row-icon', 'aria-hidden': 'true' }, e.icon),
    h('div', { class: 'row-main' },
      h('div', { class: 'row-title' }, e.text),
      h('div', { class: 'row-sub' }, [e.by ? `by ${e.by}` : null, `${timeOnly(e.createdAt)} · ${timeAgo(e.createdAt)}`].filter(Boolean).join(' · '))));
}

/** Who changed what, for families with more than one parent (and for remembering what you changed). */
export const logView = defineView({
  title: 'Family log',
  load: () => api.get('/log'),
  render: (first) => {
    let items = [...first.items];
    let next = first.nextBefore;
    const list = h('div', { class: 'stack-lg' });
    const more = h('button', { class: 'btn', type: 'button' }, 'Show older');
    const draw = () => {
      const days = new Map();
      for (const e of items) days.set(dayLabel(e.createdAt), [...(days.get(dayLabel(e.createdAt)) ?? []), e]);
      list.replaceChildren(...[...days].map(([label, rows]) => h('section', null, h('div', { class: 'section-head' }, h('h2', null, label)), h('div', { class: 'card card-flush' }, rows.map(lineRow)))));
      more.hidden = !next;
    };
    more.addEventListener('click', async () => {
      setBusy(more, true);
      try {
        const page = await api.get(`/log?before=${next}`);
        items = [...items, ...page.items];
        next = page.nextBefore;
        draw();
      } finally {
        setBusy(more, false);
      }
    });
    draw();
    return h('div', { class: 'stack-lg' },
      h('header', { class: 'page-head', style: { marginBottom: '0' } }, h('div', null, h('h1', null, 'Family log'), h('p', null, 'Changes to settings, kids and chores, and who answered what. Money moves are in Activity. Lines are kept for 6 months.'))),
      items.length ? list : h('div', { class: 'card' }, emptyState({ emoji: '📝', title: 'Nothing yet', text: 'When someone changes a setting or answers a request, it shows up here.' })),
      h('div', { style: { textAlign: 'center' } }, more));
  },
});
