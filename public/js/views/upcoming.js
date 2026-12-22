import { h } from '../dom.js';
import { api } from '../api.js';
import { defineView } from '../view.js';
import { avatar, pill, emptyState, segmented } from '../ui.js';
import { money, formatDay, dueText } from '../format.js';

const KIND = {
  allowance: { label: 'Allowance', tone: 'pos', sign: '+' },
  chore: { label: 'Chore due', tone: 'warn', sign: '+' },
  goal: { label: 'Goal date', tone: 'primary', sign: '' },
};

function dayHeading(date, today) {
  const days = Math.round((new Date(`${date}T00:00:00Z`) - new Date(`${today}T00:00:00Z`)) / 86_400_000);
  const nice = formatDay(date);
  return days === 0 ? `Today · ${nice}` : days === 1 ? `Tomorrow · ${nice}` : nice;
}

function eventRow(e, { showKid, today }) {
  const sub = [showKid ? e.kidName : null, e.kind === 'allowance' ? 'Allowance day' : e.kind === 'chore' ? (e.overdue ? dueText(e.date, today) : 'Chore') : e.overdue ? 'Goal date has passed' : `Still needs ${money(e.amountCents)}`].filter(Boolean).join(' · ');
  const amount = e.kind === 'goal' ? null : `${KIND[e.kind].sign}${money(e.amountCents)}`;
  return h('div', { class: 'row' },
    h('div', { class: 'row-icon', 'aria-hidden': 'true' }, e.emoji),
    h('div', { class: 'row-main' }, h('div', { class: 'row-title ellipsis' }, e.title), h('div', { class: 'row-sub ellipsis' }, sub)),
    showKid ? avatar({ avatar: e.avatar, color: e.color }, 'xs') : null,
    amount ? h('div', { class: `row-amount ${KIND[e.kind].tone === 'pos' ? 'pos' : ''}` }, amount) : pill(KIND.goal.label, 'primary', 'target'));
}

/** Events grouped by day, with anything overdue first. */
export function upcomingList(data, { showKid }) {
  const overdue = data.events.filter((e) => e.overdue);
  const ahead = data.events.filter((e) => !e.overdue);
  const byDay = new Map();
  for (const e of ahead) byDay.set(e.date, [...(byDay.get(e.date) ?? []), e]);
  if (!data.events.length) {
    return h('div', { class: 'card' }, emptyState({ emoji: '🗓️', title: 'Nothing coming up', text: `Allowance days, chores with due dates and goal dates in the next ${data.days} days show up here.` }));
  }
  return h('div', { class: 'stack-lg' },
    overdue.length ? h('section', null, h('div', { class: 'section-head' }, h('h2', null, 'Overdue')), h('div', { class: 'card card-flush' }, overdue.map((e) => eventRow(e, { showKid, today: data.today })))) : null,
    ...[...byDay].map(([date, events]) => h('section', null, h('div', { class: 'section-head' }, h('h2', null, dayHeading(date, data.today))), h('div', { class: 'card card-flush' }, events.map((e) => eventRow(e, { showKid, today: data.today })))))); 
}

/** A "Coming up" page. `base` is '/upcoming' (parents) or '/kid/upcoming' (kids). */
export function upcomingPage({ base, showKid, subtitle }) {
  let days = 30;
  return defineView({
    title: 'Coming up',
    autoRefresh: true,
    load: () => api.get(`${base}?days=${days}`),
    render: (data, { refresh }) =>
      h('div', { class: 'stack-lg' },
        h('header', { class: 'page-head', style: { marginBottom: '0' } },
          h('div', null, h('h1', null, 'Coming up'), h('p', null, subtitle)),
          segmented({ label: 'How far ahead', options: [[14, '2 weeks'], [30, '30 days'], [60, '60 days']], get: () => days, set: (v) => { days = v; refresh({ silent: true }); } })),
        upcomingList(data, { showKid })),
  });
}

/** The next few things, for a home screen. */
export function upcomingPreview(data, { showKid, href, max = 3 }) {
  const shown = data.events.slice(0, max);
  if (!shown.length) return null;
  return h('section', null,
    h('div', { class: 'section-head' }, h('h2', null, 'Coming up'), h('a', { class: 'btn btn-ghost btn-sm', href }, 'See all')),
    h('div', { class: 'card card-flush' }, shown.map((e) => eventRow(e, { showKid, today: data.today }))));
}
