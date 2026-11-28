import { h } from '../dom.js';
import { icon, logo } from '../icons.js';
import { api } from '../api.js';
import { cardForm } from '../card-form.js';

/**
 * Shown instead of the app while a real-money family has no card on file. A parent adds the card here; a kid is told to
 * wait for their parent. `onReady()` is called once the account can be used.
 */
export function renderCardGate({ user, onReady, onLogout }) {
  const shell = (...children) =>
    h('div', { class: 'gate' }, h('div', { class: 'gate-card card' }, h('div', { class: 'brand', style: { marginBottom: '8px' } }, logo(34), h('span', null, 'Nestly')), ...children, h('div', { class: 'gate-foot' }, h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: onLogout }, icon('logout', 16), 'Log out'))));

  if (user.role === 'kid') {
    const check = h('button', { class: 'btn btn-accent', type: 'button' }, 'Check again');
    check.addEventListener('click', async () => {
      const me = await api.get('/me').catch(() => null);
      if (me && !me.user.needsCard) onReady();
    });
    return shell(h('div', { class: 'empty', style: { padding: '12px 0' } }, h('div', { class: 'art', 'aria-hidden': 'true' }, '⏳'), h('h3', null, 'Almost ready!'), h('p', null, 'Your parent needs to finish setting up the account before you can log in. Ask them to open Nestly and add their card.'), check));
  }

  return shell(
    h('div', null, h('h1', { style: { fontSize: '1.625rem', fontWeight: 800, letterSpacing: '-0.03em' } }, 'One more step: add your card'), h('p', { class: 'text-2', style: { marginTop: '6px' } }, 'Real-money accounts need a card on file. You use it to add money to your family bank, and you can add more cards or remove them later.')),
    cardForm({ onSaved: () => onReady(), submitLabel: 'Save card' }),
  );
}
