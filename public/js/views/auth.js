import { h, setBusy } from '../dom.js';
import { icon, logo } from '../icons.js';
import { api } from '../api.js';
import { passwordField, textField } from '../ui.js';
import { state } from '../shell.js';
import { modeNote } from '../plan.js';
import { moneyCompact } from '../format.js';

/** Login / sign-up screen. Calls onAuthed({user, unread, pending}) after success. */
export function renderAuth({ onAuthed, notice }) {
  let role = 'parent';
  let mode = 'login';
  let plan = 'practice'; // the account type chosen at sign-up
  let agreed = false;
  const typed = { name: '', id: '', pw: '' }; // survives the form being redrawn (e.g. when the account type changes)
  const realAvailable = !!state.config?.payments?.available;
  const panel = h('div', { class: 'auth-card' });
  const root = h(
    'div',
    { class: 'auth' },
    h(
      'section',
      { class: 'auth-hero' },
      h('div', { class: 'brand' }, logo(40), h('span', null, 'Nestly')),
      h(
        'div',
        null,
        h('h1', null, 'Money lessons that stick.'),
        h('p', { class: 'lede' }, 'Nestly is the family bank where you set the rules and your kids watch their savings grow — one goal at a time.'),
        h(
          'div',
          { class: 'auth-points' },
          point('calendar', 'Allowance on autopilot', 'Weekly, biweekly or monthly — paid on time, every time.'),
          point('shield', 'Limits you control', 'Set spending caps, pause an account, approve requests.'),
          point('target', 'Goals kids love', 'Save toward the big stuff and celebrate when they get there.'),
        ),
      ),
      h(
        'div',
        { class: 'mock-stack', 'aria-hidden': 'true' },
        h('div', { class: 'mock mock-1' }, h('span', { class: 'avatar av-md', dataset: { color: 'pink' } }, '🦄'), h('div', null, h('b', null, '$42.50'), h('span', null, 'Mia · 3 goals'))),
        h('div', { class: 'mock mock-2' }, h('span', { class: 'avatar av-md', dataset: { color: 'teal' } }, '🐼'), h('div', null, h('b', null, '$18.00'), h('span', null, 'Leo · allowance Fri'))),
      ),
    ),
    h('section', { class: 'auth-panel' }, panel),
  );

  /** The second step of a two-factor login: a code from the authenticator app, or a recovery code. */
  function twoFactorStep(ticket, { recovery = false, message = null } = {}) {
    const code = textField({
      label: recovery ? 'Recovery code' : 'Authenticator code',
      hint: recovery ? 'One of the codes you saved when you turned on two-factor. Each works once.' : 'The 6 digits your authenticator app shows right now.',
      placeholder: recovery ? 'ABCD-EFGH-IJKL-MNOP' : '123 456',
      autocomplete: 'one-time-code',
      inputmode: recovery ? 'text' : 'numeric',
      maxlength: 24,
      autofocus: true,
    });
    const error = h('div', { class: 'form-error', role: 'alert', hidden: !message }, message ? [icon('info', 18), h('span', null, message)] : []);
    const submit = h('button', { class: 'btn btn-primary btn-lg btn-block', type: 'submit' }, 'Verify and log in');
    const form = h('form', { class: 'stack', novalidate: true }, error, code.el, submit);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      error.hidden = true;
      setBusy(submit, true);
      try {
        const result = await api.post('/auth/2fa', { ticket, code: code.input.value });
        onAuthed({ ...result, pending: 0 });
      } catch (err) {
        if (err.code === 'ticket_expired') {
          // Timed out or out of tries: back to the password step, with the reason, and without the password still filled in.
          typed.pw = '';
          notice = err.message;
          return draw();
        }
        error.replaceChildren(icon('info', 18), h('span', null, err.message));
        error.hidden = false;
        setBusy(submit, false);
        code.input.select();
      }
    });
    queueMicrotask(() => code.input.focus());
    panel.replaceChildren(
      h('div', { class: 'brand auth-mobile-brand' }),
      h('h2', null, 'Two-step check'),
      h('p', { class: 'sub' }, 'Your account is protected with two-factor sign-in.'),
      form,
      h('p', { class: 'auth-foot' }, h('button', { type: 'button', onClick: () => twoFactorStep(ticket, { recovery: !recovery }) }, recovery ? 'Use my authenticator app instead' : 'Lost your phone? Use a recovery code')),
      h('p', { class: 'auth-foot' }, h('button', { type: 'button', onClick: () => draw() }, 'Back to log in')),
    );
  }

  /** "$5–$1,000 at a time", from the server's own limits so this text can't drift from them. */
  const limitsText = () => {
    const l = state.config?.limits;
    return l ? `${moneyCompact(l.minChargeCents)}–${moneyCompact(l.maxChargeCents)} at a time` : 'money at a time';
  };

  /** Free practice vs real money. Real money is only offered where card payments are set up; the choice can't be changed later. */
  function planPicker() {
    const option = (value, emoji, title, text, disabled = false) => {
      const b = h('button', { type: 'button', class: 'plan-card', role: 'radio', 'aria-checked': String(plan === value), disabled, onClick: () => { plan = value; draw(); } },
        h('span', { class: 'e', 'aria-hidden': 'true' }, emoji), h('b', null, title), h('span', null, text));
      return b;
    };
    const real = plan === 'real';
    return h('div', { class: 'stack-sm' },
      h('div', { class: 'field' },
        h('span', { class: 'label', id: 'plan-label' }, 'Choose your account type'),
        h('div', { class: 'plan-picker', role: 'radiogroup', 'aria-labelledby': 'plan-label' },
          option('practice', '🪙', 'Free practice', 'Play money. No card needed. The best way to try Nestly with your kids.'),
          option('real', '💳', 'Real money', realAvailable ? 'Add real dollars with your card. A card is required.' : 'Needs card payments, which aren’t set up on this site yet.', !realAvailable)),
        h('div', { class: 'hint' }, 'You can’t switch later. To use the other type, create a separate account.')),
      real
        ? h('div', { class: 'banner' }, icon('info', 20), h('div', null,
            h('b', null, 'How real-money accounts work. '),
            `You add your card to a secure form from our payment provider (Nestly never sees or stores your card number), then add ${limitsText()} to your family balance. Kids’ spending is recorded in Nestly. Nestly can’t pay money out to a bank account yet, so only add what you plan to use. `,
            modeNote(state.config)))
        : null,
      real
        ? h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: agreed, onChange: (e) => { agreed = e.target.checked; } }), h('span', null, 'I understand how real-money accounts work.'))
        : null);
  }

  function point(ic, title, text) {
    return h('div', { class: 'auth-point' }, h('div', { class: 'ic' }, icon(ic, 20)), h('div', null, h('b', null, title), h('span', null, text)));
  }

  function draw() {
    const isParent = role === 'parent';
    const isSignup = isParent && mode === 'signup';
    const error = h('div', { class: 'form-error', role: 'alert', hidden: true });
    const showError = (m) => {
      error.replaceChildren(icon('info', 18), h('span', null, m));
      error.hidden = false;
    };

    const name = isSignup ? textField({ label: 'Your name', placeholder: 'Sam Rivera', autocomplete: 'name', autofocus: true }) : null;
    const id = isParent
      ? textField({ label: 'Email', type: 'email', placeholder: 'you@example.com', autocomplete: 'email', autofocus: !isSignup })
      : textField({ label: 'Username', placeholder: 'your username', autocomplete: 'username', autofocus: true });
    if (!isParent) id.input.autocapitalize = 'none';
    const pw = passwordField({
      label: isParent ? 'Password' : 'PIN',
      autocomplete: isSignup ? 'new-password' : 'current-password',
      hint: isSignup ? 'At least 8 characters.' : undefined,
    });
    const submit = h('button', { class: 'btn btn-primary btn-lg btn-block', type: 'submit' }, isSignup ? (plan === 'real' ? 'Continue to add my card' : 'Create my account') : isParent ? 'Log in' : "Let's go!");
    const planChoice = isSignup ? planPicker() : null;
    for (const [field, key] of [[name, 'name'], [id, 'id'], [pw, 'pw']]) {
      if (!field) continue;
      field.input.value = typed[key];
      field.input.addEventListener('input', () => (typed[key] = field.input.value));
    }

    const form = h(
      'form',
      { class: 'stack', novalidate: true },
      notice && !isSignup ? h('div', { class: 'banner warn' }, icon('info', 20), h('div', null, notice)) : null,
      error,
      planChoice,
      name?.el,
      id.el,
      pw.el,
      submit,
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      error.hidden = true;
      setBusy(submit, true);
      try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (isSignup && plan === 'real' && !agreed) throw new Error('Please tick the box to confirm you understand how real-money accounts work.');
        const result = isSignup
          ? await api.post('/auth/register', { name: name.input.value, email: id.input.value, password: pw.input.value, timezone: tz, plan, agree: plan === 'real' ? agreed : undefined })
          : await api.post('/auth/login', { role, identifier: id.input.value, password: pw.input.value });
        // A parent with two-factor on gets a ticket instead of a session: ask for the code next.
        if (result.needsTwoFactor) return twoFactorStep(result.ticket);
        onAuthed({ ...result, pending: 0 });
      } catch (err) {
        showError(err.message);
        setBusy(submit, false);
      }
    });

    const tabs = h(
      'div',
      { class: 'role-tabs', role: 'tablist' },
      ['parent', 'kid'].map((r) =>
        h('button', { type: 'button', role: 'tab', 'aria-selected': String(role === r), onClick: () => { role = r; mode = 'login'; typed.id = ''; typed.pw = ''; draw(); } }, h('span', { 'aria-hidden': 'true' }, r === 'parent' ? '🧑‍💼' : '🦊'), r === 'parent' ? "I'm a parent" : "I'm a kid"),
      ),
    );

    const heading = isSignup ? 'Create your family bank' : isParent ? 'Welcome back' : 'Hi there! 👋';
    const sub = isSignup ? (plan === 'real' ? 'Next you’ll add a card. It takes a minute.' : 'Free to try. Add your kids in a minute.') : isParent ? 'Log in to manage your family’s money.' : 'Log in with the username and PIN your parent gave you.';
    panel.replaceChildren(
      h('div', { class: 'brand auth-mobile-brand' }),
      tabs,
      h('h2', null, heading),
      h('p', { class: 'sub' }, sub),
      form,
      isParent
        ? h('p', { class: 'auth-foot' }, isSignup ? 'Already have an account? ' : 'New to Nestly? ', h('button', { type: 'button', onClick: () => { mode = isSignup ? 'login' : 'signup'; draw(); } }, isSignup ? 'Log in' : 'Create an account'))
        : h('p', { class: 'auth-foot' }, 'Forgot your PIN? Ask your parent to reset it.'),
    );
  }
  draw();
  return root;
}
