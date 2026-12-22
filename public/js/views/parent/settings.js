import { h, setBusy } from '../../dom.js';
import { icon } from '../../icons.js';
import { api } from '../../api.js';
import { defineView } from '../../view.js';
import { state, changePasswordDialog } from '../../shell.js';
import { toast, textField } from '../../ui.js';
import { rulesCard, displayCard, devicesCard, dataCard } from './account.js';
import { isReal, modeNote } from '../../plan.js';
import { familyCard, emailCard } from './family.js';

export const settingsView = defineView({
  title: 'Settings',
  load: async () => {
    const [me, rules] = await Promise.all([api.get('/me'), api.get('/rules')]);
    return { ...me, ...rules };
  },
  render: ({ user, rules }) => {
    const name = textField({ label: 'Your name', value: user.name, maxlength: 60 });
    const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [user.timezone];
    if (!zones.includes(user.timezone)) zones.unshift(user.timezone);
    const tz = h('select', { class: 'select', id: 'tz', disabled: user.isOwner === false }, zones.map((z) => h('option', { value: z, selected: z === user.timezone }, z.replace(/_/g, ' '))));
    const owner = user.isOwner !== false;
    const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save changes');
    const form = h('form', { class: 'stack', novalidate: true },
      name.el,
      h('div', { class: 'field' }, h('label', { for: 'tz' }, 'Time zone'), tz, h('div', { class: 'hint' }, owner ? 'Allowances are paid at the start of your day in this time zone.' : 'The family’s time zone is set by the account owner.')),
      h('div', null, save));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      setBusy(save, true);
      try {
        const r = await api.patch('/me', { name: name.input.value, timezone: owner ? tz.value : undefined });
        state.user = r.user;
        toast('Settings saved');
      } catch (err) {
        toast(err.message, { tone: 'error' });
      } finally {
        setBusy(save, false);
      }
    });
    if ((location.hash.split('?')[1] ?? '').includes('focus=rules')) setTimeout(() => document.getElementById('rules')?.scrollIntoView({ block: 'start' }), 60);
    return h('div', { class: 'stack-lg', style: { maxWidth: '640px' } },
      h('header', { class: 'page-head', style: { marginBottom: '0' } }, h('div', null, h('h1', null, 'Settings'), h('p', null, user.email))),
      h('section', { class: 'card' }, h('h2', { class: 'card-title', style: { marginBottom: '16px' } }, 'Profile'), form),
      familyCard(),
      emailCard(),
      h('section', { class: 'card' },
        h('div', { class: 'control' },
          h('div', null, h('b', null, 'Account type'), h('div', { class: 'desc' }, isReal(user) ? 'Real money: you add money with a card.' : 'Free practice: play money, no card.')),
          isReal(user) && owner ? h('a', { class: 'btn btn-sm', href: '#/funding' }, icon('card', 16), 'Cards') : null),
        h('p', { class: 'tiny muted', style: { marginTop: '10px' } }, 'An account’s type is set when it’s created and can’t be changed. To use the other type, create a separate account.')),
      rulesCard({ rules }),
      displayCard(),
      h('section', { class: 'card' }, h('div', { class: 'control' }, h('div', null, h('b', null, 'Password'), h('div', { class: 'desc' }, 'Changing it signs you out on other devices.')), h('button', { class: 'btn btn-sm', onClick: () => changePasswordDialog(user) }, icon('key', 16), 'Change'))),
      devicesCard(),
      owner ? dataCard(user) : null,
      isReal(user)
        ? h('section', { class: 'card' }, h('h2', { class: 'card-title' }, 'About real-money accounts'), h('p', { class: 'text-2', style: { marginTop: '8px' } }, `Money you add by card is real, but Nestly can’t pay it out to a bank account yet, so only add what you plan to use. ${modeNote(state.config)}`.trim()))
        : h('section', { class: 'card' }, h('h2', { class: 'card-title' }, 'About practice money'), h('p', { class: 'text-2', style: { marginTop: '8px' } }, 'This is a free practice account: balances are play money and nothing here is connected to a real bank account or card. Want real money? Create a separate real-money account.')));
  },
});
