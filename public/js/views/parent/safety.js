import { h, setBusy } from '../../dom.js';
import { icon } from '../../icons.js';
import { api } from '../../api.js';
import { defineView } from '../../view.js';
import { avatar, pill, toast, openModal, confirmModal, textField, passwordField, banner, emptyState } from '../../ui.js';
import { timeAgo } from '../../format.js';

/** A form that lives inside a dialog step (not a dialog of its own): shows errors inline, moves on when onSubmit succeeds. */
function stepForm({ fields, submitLabel, onSubmit, tone = 'primary' }) {
  const error = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { class: `btn btn-${tone}`, type: 'submit' }, submitLabel);
  const form = h('form', { class: 'stack', novalidate: true }, error, ...fields, h('div', null, submit));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    error.hidden = true;
    setBusy(submit, true);
    try {
      await onSubmit();
    } catch (err) {
      error.replaceChildren(icon('info', 18), h('span', null, err.message));
      error.hidden = false;
      setBusy(submit, false);
    }
  });
  return form;
}

const codeField = (label = 'Code from your authenticator app') => textField({ label, hint: 'The 6 digits it shows right now.', placeholder: '123 456', autocomplete: 'one-time-code', inputmode: 'numeric', maxlength: 24, autofocus: true });

// ───────────────────────── recovery codes ─────────────────────────

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Shown once: the codes can't be looked at again, only replaced. */
function recoveryCodesStep(codes, { onDone }) {
  const text = codes.join('\n');
  const saved = h('input', { type: 'checkbox' });
  const done = h('button', { class: 'btn btn-primary', type: 'button', disabled: true, onClick: onDone }, 'Done');
  saved.addEventListener('change', () => (done.disabled = !saved.checked));
  const copy = h('button', { class: 'btn btn-sm', type: 'button' }, 'Copy');
  copy.addEventListener('click', async () => {
    if (await copyText(text)) toast('Copied');
    else toast('Couldn’t copy. Select the codes and copy them by hand.', { tone: 'error' });
  });
  const download = h('button', { class: 'btn btn-sm', type: 'button', onClick: () => {
    const url = URL.createObjectURL(new Blob([`Nestly recovery codes\nEach one works once.\n\n${text}\n`], { type: 'text/plain' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'nestly-recovery-codes.txt' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } }, icon('download', 15), 'Download');
  return h('div', { class: 'stack' },
    banner('warn', 'key', h('b', null, 'Save these recovery codes now. '), 'If you lose your phone, each code gets you in once. You won’t be able to see them again.'),
    h('ul', { class: 'recovery-codes' }, codes.map((c) => h('li', null, c))),
    h('div', { class: 'cluster' }, copy, download),
    h('label', { class: 'check' }, saved, h('span', null, 'I’ve saved these codes somewhere safe.')),
    h('div', null, done));
}

// ───────────────────────── turning it on ─────────────────────────

/** Puts a step into a dialog and moves focus to its first field. */
function showStep(modal, node) {
  modal.bodyEl.replaceChildren(node);
  node.querySelector?.('input:not([type=checkbox]), button')?.focus();
}

function setupFlow(onDone) {
  // The page refreshes whenever the dialog closes, however it closes, so what it shows always matches the server.
  const modal = openModal({ title: 'Turn on two-factor sign-in', subtitle: 'A code from an authenticator app will be needed to log in.', body: h('div'), onClose: onDone });
  const show = (node) => showStep(modal, node);
  const finish = () => {
    modal.lock(false);
    modal.close();
  };

  const pw = passwordField({ label: 'Your password', autofocus: true });
  const askPassword = () =>
    stepForm({
      fields: [h('p', { class: 'text-2' }, 'Use an app like Google Authenticator, Microsoft Authenticator, 1Password or Authy. First, confirm it’s you.'), pw.el],
      submitLabel: 'Continue',
      onSubmit: async () => showSecret(await api.post('/security/2fa/setup', { password: pw.input.value })),
    });

  const showSecret = ({ secret, otpauthUrl }) => {
    const code = codeField();
    show(
      stepForm({
        fields: [
          h('ol', { class: 'steps-list' },
            h('li', null, 'In your authenticator app, add a new account and choose “enter a setup key”.'),
            h('li', null, 'Type this key (spaces don’t matter):', h('div', { class: 'secret-key' }, secret), h('a', { class: 'small', href: otpauthUrl }, 'On your phone? Open it in your authenticator app')),
            h('li', null, 'Then type the 6-digit code the app shows:')),
          code.el,
        ],
        submitLabel: 'Turn on',
        onSubmit: async () => {
          const { recoveryCodes } = await api.post('/security/2fa/enable', { code: code.input.value });
          toast('Two-factor sign-in is on', { emoji: '🔐' });
          modal.lock(); // the codes can't be shown again: only "Done" closes this step
          show(recoveryCodesStep(recoveryCodes, { onDone: finish }));
        },
      }),
    );
  };
  show(askPassword());
}

// ───────────────────────── turning it off / new recovery codes ─────────────────────────

function proveDialog({ title, subtitle, submitLabel, tone, run, onClose }) {
  const pw = passwordField({ label: 'Your password', autofocus: true });
  const code = codeField('Code from your app, or a recovery code');
  code.input.setAttribute('autocomplete', 'one-time-code');
  const modal = openModal({ title, subtitle, body: h('div'), onClose });
  showStep(modal, stepForm({ fields: [pw.el, code.el], submitLabel, tone, onSubmit: () => run({ password: pw.input.value, code: code.input.value }, modal) }));
}

// ───────────────────────── the page ─────────────────────────

function twoFactorCard(tf, refresh) {
  return h(
    'section',
    { class: 'card' },
    h('div', { class: 'cluster', style: { marginBottom: '6px' } }, h('h2', { class: 'card-title' }, 'Two-factor sign-in'), tf.enabled ? pill('On', 'pos', 'check') : pill('Off', '')),
    h('p', { class: 'text-2' }, tf.enabled
      ? 'Logging in needs your password and a code from your authenticator app. That keeps your family’s account safe even if your password leaks.'
      : 'Add a second step to logging in: a code from an authenticator app. Highly recommended for an account that handles money.'),
    tf.enabled ? h('p', { class: 'small muted', style: { marginTop: '8px' } }, `${tf.recoveryLeft} recovery code${tf.recoveryLeft === 1 ? '' : 's'} left${tf.recoveryLeft <= 2 ? '. Make new ones soon.' : '.'}`) : null,
    h('div', { class: 'cluster', style: { marginTop: '14px' } },
      tf.enabled
        ? [
            h('button', { class: 'btn btn-sm', onClick: () => proveDialog({
              title: 'Make new recovery codes',
              subtitle: 'The old ones stop working.',
              submitLabel: 'Make new codes',
              onClose: () => refresh({ silent: true }),
              run: async (body, modal) => {
                const { recoveryCodes } = await api.post('/security/2fa/recovery', body);
                modal.lock(); // the old codes are already gone: make sure these get seen
                showStep(modal, recoveryCodesStep(recoveryCodes, { onDone: () => { modal.lock(false); modal.close(); } }));
              },
            }) }, icon('key', 15), 'New recovery codes'),
            h('button', { class: 'btn btn-sm btn-danger-soft', onClick: () => proveDialog({
              title: 'Turn off two-factor sign-in?',
              subtitle: 'Your account will be protected by your password alone.',
              submitLabel: 'Turn off',
              tone: 'danger',
              onClose: () => refresh({ silent: true }),
              run: async (body, modal) => {
                await api.post('/security/2fa/disable', body);
                toast('Two-factor sign-in is off');
                modal.close();
              },
            }) }, 'Turn off'),
          ]
        : h('button', { class: 'btn btn-primary', onClick: () => setupFlow(() => refresh({ silent: true })) }, icon('shield', 17), 'Turn on')),
  );
}

function kidRow(k, refresh) {
  const toggle = h('button', { class: `btn btn-sm ${k.locked ? 'btn-primary' : ''}`, type: 'button' }, k.locked ? 'Resume login' : 'Pause login');
  toggle.addEventListener('click', () => {
    const run = async (locked) => {
      await api.post(`/kids/${k.id}/login-lock`, { locked });
      toast(locked ? `${k.name}’s login is paused` : `${k.name} can log in again`, { emoji: locked ? '⏸️' : '▶️' });
      refresh({ silent: true });
    };
    if (k.locked) return run(false).catch((e) => toast(e.message, { tone: 'error' }));
    confirmModal({ title: `Pause ${k.name}’s login?`, text: `${k.name} is signed out right away and can’t log in until you resume it. Their money and goals stay safe.`, confirmLabel: 'Pause login', onConfirm: () => run(true) });
  });
  const signOut = h('button', { class: 'btn btn-sm', type: 'button', disabled: k.devices === 0 }, 'Sign out everywhere');
  signOut.addEventListener('click', () =>
    confirmModal({
      title: `Sign ${k.name} out everywhere?`,
      text: 'Every device where they’re logged in is signed out. They can log back in with their PIN.',
      confirmLabel: 'Sign out',
      onConfirm: async () => {
        await api.post(`/kids/${k.id}/sign-out`, {});
        toast(`${k.name} was signed out`, { emoji: '👋' });
        refresh({ silent: true });
      },
    }),
  );
  return h('div', { class: 'row kid-login', dataset: { color: k.color } },
    avatar(k, 'sm'),
    h('div', { class: 'row-main' },
      h('div', { class: 'row-title' }, k.name, ' ', k.locked ? pill('Login paused', 'warn', 'pause') : null, ' ', k.lockedOut ? pill('Locked out for a few minutes', 'neg') : null),
      h('div', { class: 'row-sub' }, [k.lastLoginAt ? `Last signed in ${timeAgo(k.lastLoginAt)}` : 'Hasn’t signed in yet', `${k.devices} device${k.devices === 1 ? '' : 's'} signed in`, k.wrongPins ? `${k.wrongPins} wrong PIN${k.wrongPins === 1 ? '' : 's'} recently` : null].filter(Boolean).join(' · '))),
    h('div', { class: 'cluster', style: { gap: '8px' } }, toggle, signOut));
}

export const safetyView = defineView({
  title: 'Safety',
  autoRefresh: false,
  load: () => api.get('/security'),
  render: (d, { refresh }) =>
    h(
      'div',
      { class: 'stack-lg', style: { maxWidth: '760px' } },
      h('header', { class: 'page-head', style: { marginBottom: '0' } }, h('div', null, h('h1', null, 'Safety'), h('p', null, 'Keep your family’s account and your kids’ logins safe.'))),
      twoFactorCard(d.twoFactor, refresh),
      h('section', null,
        h('div', { class: 'section-head' }, h('h2', null, 'Your kids’ logins')),
        d.kids.length
          ? h('div', { class: 'card card-flush' }, d.kids.map((k) => kidRow(k, refresh)))
          : h('div', { class: 'card' }, emptyState({ emoji: '🧒', title: 'No kids yet', text: 'When you add a kid, you can see their logins and pause them here.' }))),
      h('section', { class: 'card' },
        h('h2', { class: 'card-title', style: { marginBottom: '10px' } }, 'Safety tips'),
        h('ul', { class: 'plain-list' },
          h('li', null, 'Pick a PIN that’s easy for your kid to remember but hard to guess, and remind them never to share it.'),
          h('li', null, 'Check “Where you’re signed in” in Settings now and then, and sign out any device you don’t recognise.'),
          h('li', null, 'Save your recovery codes somewhere other than your phone, like a password manager or a printed copy.')),
        h('div', { style: { marginTop: '12px' } }, h('a', { class: 'btn btn-sm', href: '#/settings' }, icon('devices', 15), 'Where I’m signed in'))),
    ),
});
