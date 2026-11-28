import { h, setBusy } from '../../dom.js';
import { icon } from '../../icons.js';
import { api } from '../../api.js';
import { meter, pill, toast, openModal } from '../../ui.js';
import { timeAgo, money, weekRange, formatDay } from '../../format.js';

/** Cheers from a parent, with a one-tap thank-you. Shows nothing when there are none. */
export function cheersSection(d, onChange) {
  const shown = [...d.cheers].sort((a, b) => Number(a.thanked) - Number(b.thanked)).slice(0, 2);
  if (!shown.length) return null;
  return h(
    'section',
    null,
    h('div', { class: 'section-head' }, h('h2', null, 'Cheers 🎉')),
    h('div', { class: 'stack-sm' }, shown.map((c) => {
      const thanks = h('button', { class: 'btn btn-sm btn-accent', type: 'button' }, icon('heart', 15), 'Say thanks');
      thanks.addEventListener('click', async () => {
        setBusy(thanks, true);
        try {
          await api.post(`/kid/cheers/${c.id}/thanks`);
          toast(`${c.from} will love that`, { emoji: '💛' });
          onChange();
        } catch (e) {
          toast(e.message, { tone: 'error' });
          setBusy(thanks, false);
        }
      });
      return h('div', { class: 'card cheer-card' },
        h('span', { class: 'cheer-emoji', 'aria-hidden': 'true' }, c.emoji),
        h('div', { class: 'grow' }, h('div', { class: 'row-title' }, `“${c.message}”`), h('div', { class: 'row-sub' }, `From ${c.from} · ${timeAgo(c.createdAt)}`)),
        c.thanked ? pill('Thanked 💛', 'pos') : thanks);
    })),
  );
}

/** A nudge toward today's lesson, with progress and the learning streak. */
export function learningCard(d) {
  const l = d.learning;
  return h(
    'section',
    { class: 'card learn-mini' },
    h('div', { class: 'spread', style: { gap: '12px', alignItems: 'flex-start' } },
      h('div', { class: 'row-title' }, '💡 Money Smarts'),
      l.streak ? pill(`🔥 ${l.streak}-day streak`, 'warn') : null),
    h('p', { class: 'small muted', style: { margin: '6px 0 12px' } }, l.passedCount === l.total ? 'You passed every lesson. Amazing!' : l.doneToday ? 'Nice work today! Want to try another?' : 'Learn something new in two minutes.'),
    meter({ label: `${l.passedCount} of ${l.total} lessons`, value: l.passedCount, max: l.total, textRight: '', tone: 'pos' }),
    h('a', { class: 'btn btn-sm', href: '#/learn', style: { marginTop: '14px' } }, l.passedCount === l.total ? 'Review lessons' : l.doneToday ? 'More lessons' : 'Start a lesson', icon('right', 15)),
  );
}

/** The family's house rules, tucked into a disclosure so they're there when you need them. */
export function rulesCard(d) {
  if (!d.rules.length) return null;
  return h(
    'details',
    { class: 'card rules-card' },
    h('summary', null, h('span', { 'aria-hidden': 'true' }, '📜'), h('b', null, `House rules (${d.rules.length})`), icon('right', 16)),
    h('ol', { class: 'rules-list' }, d.rules.map((r) => h('li', null, r))),
    h('p', { class: 'tiny muted' }, `Set by ${d.parentName}`),
  );
}

// ───────────────────────── levels, quests, my week ─────────────────────────

/** "How do I earn XP?" — never a mystery. */
let rulesLoading = false;
export async function xpRulesDialog() {
  if (rulesLoading) return; // a double tap while it loads must not stack two dialogs
  rulesLoading = true;
  let p;
  try {
    p = await api.get('/kid/progress');
  } catch (e) {
    return toast(e.message, { tone: 'error' });
  } finally {
    rulesLoading = false;
  }
  openModal({
    title: 'How to earn XP',
    subtitle: 'XP raises your level. Higher levels unlock new avatars.',
    body: h('div', { class: 'stack' },
      h('ul', { class: 'xp-rules' }, p.xpRules.map((r) => h('li', null, h('span', { class: 'e', 'aria-hidden': 'true' }, r.emoji), h('span', { class: 'grow' }, r.text), h('b', null, `+${r.xp}`)))),
      h('p', { class: 'small muted' }, 'XP is never taken away, and nothing here touches your money.')),
  });
}

/** Your level, a bar toward the next one, and a way to see how XP works. */
export function levelCard(p) {
  const next = p.next;
  return h(
    'section',
    { class: 'card level-card' },
    h('div', { class: 'level-badge', 'aria-hidden': 'true' }, p.emoji),
    h('div', { class: 'grow' },
      h('div', { class: 'row-title', style: { fontWeight: 800, fontSize: '1.125rem' } }, `Level ${p.level} · ${p.name}`),
      next
        ? meter({ label: `${p.xp} XP`, value: p.intoLevel, max: p.span, textRight: `${next.xpToGo} to ${next.emoji} ${next.name}`, tone: 'pos' })
        : h('p', { class: 'small muted' }, `${p.xp} XP. You reached the top level!`),
      h('button', { class: 'link-btn', type: 'button', onClick: xpRulesDialog }, 'How do I earn XP?')),
  );
}

/** This week's three quests with progress. */
export function questsSection(p) {
  return h(
    'section',
    null,
    h('div', { class: 'section-head' }, h('h2', null, 'Weekly quests ⚡'), h('span', { class: 'small muted' }, `${p.questsDone} of ${p.quests.length} done · until ${formatDay(p.weekEnds, { weekday: 'short', month: 'short', day: 'numeric' })}`)),
    h('div', { class: 'stack-sm' }, p.quests.map((x) =>
      h('div', { class: `card quest ${x.done ? 'done' : ''}` },
        h('span', { class: 'quest-emoji', 'aria-hidden': 'true' }, x.done ? '✅' : x.emoji),
        h('div', { class: 'grow' },
          h('div', { class: 'row-title' }, x.title),
          h('div', { class: 'row-sub' }, x.text),
          x.target > 1 ? meter({ label: '', value: x.count, max: x.target, textRight: `${x.count} / ${x.target}`, tone: x.done ? 'pos' : '' }) : null),
        h('span', { class: 'pill pill-primary' }, '+30 XP')))),
  );
}

/** A short look back at the week so far. */
export function weekCard(recap) {
  const w = recap.week;
  const stats = [
    w.choresDone ? ['🧹', `${w.choresDone} chore${w.choresDone === 1 ? '' : 's'}`] : null,
    w.savedCents > 0 ? ['🐷', `${money(w.savedCents)} saved`] : null,
    w.lessonsPassed ? ['💡', `${w.lessonsPassed} lesson${w.lessonsPassed === 1 ? '' : 's'}`] : null,
    w.questsDone ? ['⚡', `${w.questsDone} quest${w.questsDone === 1 ? '' : 's'}`] : null,
  ].filter(Boolean);
  return h(
    'section',
    { class: 'card' },
    h('div', { class: 'section-head', style: { marginBottom: '10px' } }, h('h2', null, 'My week'), h('span', { class: 'small muted' }, weekRange(recap.weekStart, recap.weekEnd))),
    stats.length
      ? h('div', { class: 'cluster' }, stats.map(([e, t]) => h('span', { class: 'pill pill-primary' }, `${e} ${t}`)))
      : h('p', { class: 'small muted' }, 'A fresh week. Do a chore, a lesson or a quest to get started!'),
    recap.highlights.length ? h('ul', { class: 'plain-list', style: { marginTop: '10px' } }, recap.highlights.slice(0, 3).map((t) => h('li', null, t))) : null,
  );
}


