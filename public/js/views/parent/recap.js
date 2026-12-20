import { h } from '../../dom.js';
import { icon } from '../../icons.js';
import { api } from '../../api.js';
import { defineView } from '../../view.js';
import { avatar, emptyState } from '../../ui.js';
import { money, weekRange } from '../../format.js';

const MAX_BACK = 8;
const weeksFromHash = () => {
  const n = Number(new URLSearchParams(location.hash.split('?')[1] ?? '').get('weeks'));
  return Number.isInteger(n) && n >= 0 && n <= MAX_BACK ? n : 0;
};

/** "▲ 2 more than last week" style comparison. `isMoney` formats cents. */
function compare(now, before, isMoney = false) {
  const diff = now - before;
  if (diff === 0) return h('span', { class: 'delta same' }, before === 0 && now === 0 ? '' : 'same as the week before');
  const amount = isMoney ? money(Math.abs(diff)) : String(Math.abs(diff));
  return h('span', { class: `delta ${diff > 0 ? 'up' : 'down'}` }, `${diff > 0 ? '▲' : '▼'} ${amount} ${diff > 0 ? 'more' : 'less'} than the week before`);
}

const tile = (emoji, label, value, foot) => h('div', { class: 'card stat' }, h('div', { class: 'label' }, h('span', { 'aria-hidden': 'true' }, emoji), label), h('div', { class: 'value' }, value), h('div', { class: 'foot' }, foot ?? ' '));

function kidCard(k) {
  const w = k.week;
  const b = k.before;
  const earned = w.choreCents + w.allowanceCents + w.giftCents;
  const earnedBefore = b.choreCents + b.allowanceCents + b.giftCents;
  const row = (emoji, label, value, cmp) => h('div', { class: 'recap-row' }, h('span', { class: 'e', 'aria-hidden': 'true' }, emoji), h('div', { class: 'grow' }, h('div', null, label), cmp), h('b', null, value));
  return h(
    'section',
    { class: 'card', dataset: { color: k.color } },
    h('div', { class: 'cluster', style: { flexWrap: 'nowrap', marginBottom: '12px' } }, avatar(k, 'md'), h('div', { class: 'grow' }, h('div', { style: { fontWeight: 800, fontSize: '1.125rem' } }, k.name), h('div', { class: 'small muted' }, `${k.level.emoji} Level ${k.level.level} · ${k.level.name}`)), h('a', { class: 'btn btn-sm', href: `#/kids/${k.id}` }, 'Open', icon('right', 15))),
    h('div', { class: 'recap-rows' },
      row('🧹', 'Chores finished', String(w.choresDone), compare(w.choresDone, b.choresDone)),
      row('💵', 'Money in (chores, allowance, gifts)', money(earned), compare(earned, earnedBefore, true)),
      row('🛍️', 'Spent', money(w.spentCents), compare(w.spentCents, b.spentCents, true)),
      row('🐷', 'Saved toward goals', money(w.savedCents), compare(w.savedCents, b.savedCents, true)),
      row('💡', 'Lessons passed', String(w.lessonsPassed), compare(w.lessonsPassed, b.lessonsPassed)),
      row('⚡', 'Quests finished', String(w.questsDone), compare(w.questsDone, b.questsDone))),
    w.goalsReached.length ? h('p', { class: 'small', style: { marginTop: '10px', fontWeight: 700 } }, w.goalsReached.map((g) => `🏆 Reached ${g.emoji} ${g.name}`).join(' · ')) : null,
  );
}

/** A friendly look at how the family's week went. Week by week, with the week before for comparison. */
export const recapView = defineView({
  title: 'Weekly recap',
  load: () => api.get(`/recap?weeks=${weeksFromHash()}`),
  render: (r) => {
    const t = r.totals;
    const link = (weeks, label, ic, right = false) => h('a', { class: 'btn btn-sm', href: weeks === 0 ? '#/recap' : `#/recap?weeks=${weeks}` }, right ? label : ic, right ? ic : label);
    return h(
      'div',
      { class: 'stack-lg' },
      h('header', { class: 'page-head', style: { marginBottom: '0' } },
        h('div', null, h('h1', null, 'Weekly recap'), h('p', null, `${r.isCurrent ? 'This week' : r.weeksAgo === 1 ? 'Last week' : `${r.weeksAgo} weeks ago`} · ${weekRange(r.weekStart, r.weekEnd)}`)),
        h('div', { class: 'cluster' },
          r.weeksAgo < MAX_BACK ? link(r.weeksAgo + 1, 'Earlier', icon('left', 15)) : null,
          r.weeksAgo > 0 ? link(r.weeksAgo - 1, 'Later', icon('right', 15), true) : null)),
      !r.kids.length
        ? h('div', { class: 'card' }, emptyState({ emoji: '🧒', title: 'Add a kid to see their week', text: 'Recaps show chores, saving, lessons and more.', action: h('a', { class: 'btn btn-primary', href: '#/kids' }, 'Go to Kids') }))
        : h('div', { class: 'stack-lg' },
            h('section', { class: 'grid grid-3 stats' },
              tile('🧹', 'Chores finished', String(t.choresDone)),
              tile('💵', 'Money earned', money(t.earnedCents), 'chores, allowance and gifts'),
              tile('🐷', 'Saved toward goals', money(t.savedCents)),
              tile('🛍️', 'Spent', money(t.spentCents)),
              tile('💡', 'Lessons passed', String(t.lessonsPassed)),
              tile('🏆', 'Goals reached', String(t.goalsReached))),
            h('section', { class: 'card' },
              h('h2', { class: 'card-title', style: { marginBottom: '10px' } }, 'Highlights'),
              r.highlights.length ? h('ul', { class: 'plain-list' }, r.highlights.map((x) => h('li', null, x))) : h('p', { class: 'muted' }, r.isCurrent ? 'A quiet start to the week. Highlights show up as your kids get things done.' : 'A quiet week.')),
            h('div', { class: 'grid grid-2' }, r.kids.map(kidCard))),
    );
  },
});
