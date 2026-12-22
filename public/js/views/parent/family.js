import { h, setBusy } from '../../dom.js';
import { icon } from '../../icons.js';
import { api } from '../../api.js';
import { toast, confirmModal, passwordField, pill, switchControl, openModal } from '../../ui.js';
import { timeAgo } from '../../format.js';

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const expiresText = (iso) => {
  const days = Math.max(1, Math.ceil((new Date(iso) - Date.now()) / 86_400_000));
  return days === 1 ? 'expires within a day' : `expires in ${days} days`;
};

/** The code is shown once, so the dialog is locked until they say they have it. */
function inviteDialog(invite, { onDone }) {
  const link = `${location.origin}/#/join/${invite.code}`;
  const copy = (text, what) => async () => toast((await copyText(text)) ? `${what} copied` : 'Copy didn’t work. Select it and copy by hand.', { tone: 'success' });
  const done = h('button', { class: 'btn btn-primary', type: 'button' }, 'I’ve shared it');
  const modal = openModal({
    title: 'Invite a co-parent',
    subtitle: 'Send them this. It works once, and only for 7 days.',
    body: h('div', { class: 'stack' },
      h('div', { class: 'code-box', 'aria-label': 'Invite code' }, invite.code),
      h('div', { class: 'cluster' },
        h('button', { class: 'btn', type: 'button', onClick: copy(invite.code, 'Code') }, icon('copy', 16), 'Copy code'),
        h('button', { class: 'btn', type: 'button', onClick: copy(link, 'Link') }, icon('link', 16), 'Copy link')),
      h('p', { class: 'small muted' }, 'They create their own account with their own email and password, and then help look after your kids. They can’t see your cards or delete the account.'),
      h('p', { class: 'small muted' }, 'This code can’t be shown again. If you lose it, cancel the invite and make a new one.')),
    footer: h('div', { class: 'modal-foot' }, done),
    onClose: onDone,
  });
  modal.lock();
  done.addEventListener('click', () => {
    modal.lock(false);
    modal.close();
  });
}

function removeDialog(member, { onDone }) {
  const pw = passwordField({ label: 'Your password', autofocus: true });
  confirmModal({
    title: `Remove ${member.name}?`,
    text: `${member.name} can’t sign in to your family any more, and their login is deleted. Anything they did stays in your history.`,
    extra: pw.el,
    confirmLabel: 'Remove',
    onConfirm: async () => {
      await api.del(`/family/members/${member.id}`, { password: pw.input.value });
      toast(`${member.name} was removed`);
      onDone();
    },
  });
}

function leaveDialog() {
  const pw = passwordField({ label: 'Your password', autofocus: true });
  confirmModal({
    title: 'Leave this family?',
    text: 'You’ll be signed out and your login is deleted. The family and its kids stay as they are, and you can be invited again later.',
    extra: pw.el,
    confirmLabel: 'Leave family',
    onConfirm: async () => {
      await api.post('/family/leave', { password: pw.input.value });
      try {
        sessionStorage.setItem('nestly-notice', 'You left the family.');
      } catch {
        /* the sign-in screen just won't say so */
      }
      location.reload();
      return false;
    },
  });
}

/** Who looks after this family: the owner, co-parents, and (for the owner) invites that are waiting. */
export function familyCard() {
  const body = h('div', { class: 'stack' }, h('div', { class: 'skeleton', style: { height: '56px' } }));
  const card = h('section', { class: 'card', id: 'family' }, h('h2', { class: 'card-title' }, 'Parents in this family'), h('p', { class: 'small muted', style: { margin: '4px 0 14px' } }, 'Everyone here sees the same kids and money, and everyone gets the same alerts.'), body);

  async function load() {
    try {
      const d = await api.get('/family');
      const invite = h('button', { class: 'btn btn-sm', type: 'button' }, icon('plus', 16), 'Invite a co-parent');
      invite.addEventListener('click', async () => {
        setBusy(invite, true);
        try {
          inviteDialog(await api.post('/family/invites'), { onDone: load });
        } catch (e) {
          toast(e.message, { tone: 'error' });
        } finally {
          setBusy(invite, false);
        }
      });
      const cancel = (inv) => async (e) => {
        setBusy(e.currentTarget, true);
        try {
          await api.del(`/family/invites/${inv.id}`);
          toast('Invite cancelled');
          load();
        } catch (err) {
          toast(err.message, { tone: 'error' });
          load();
        }
      };
      body.replaceChildren(
        h('div', { class: 'list' },
          d.members.map((m) =>
            h('div', { class: 'row' },
              h('div', { class: 'row-icon info', 'aria-hidden': 'true' }, (m.name.trim()[0] ?? '?').toUpperCase()),
              h('div', { class: 'row-main' },
                h('div', { class: 'row-title' }, m.name, ' ', m.id === d.meId ? pill('You', 'pos') : null, ' ', m.role === 'owner' ? pill('Owner', 'primary') : null),
                h('div', { class: 'row-sub ellipsis' }, m.lastLoginAt ? `Last here ${timeAgo(m.lastLoginAt)}` : 'Hasn’t logged in yet')),
              d.isOwner && m.role !== 'owner' ? h('button', { class: 'btn btn-sm btn-danger-soft', type: 'button', onClick: () => removeDialog(m, { onDone: load }) }, 'Remove') : null))),
        ...d.invites.map((inv) =>
          h('div', { class: 'row' },
            h('div', { class: 'row-icon', 'aria-hidden': 'true' }, icon('mail', 20)),
            h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, 'Invite waiting'), h('div', { class: 'row-sub' }, expiresText(inv.expiresAt))),
            h('button', { class: 'btn btn-sm btn-ghost', type: 'button', onClick: cancel(inv) }, 'Cancel'))),
        d.isOwner
          ? h('div', null, invite, h('p', { class: 'tiny muted', style: { marginTop: '8px' } }, `Up to ${d.maxCoParents} co-parents. Invites and co-parents both count.`))
          : h('div', null, h('button', { class: 'btn btn-sm btn-danger-soft', type: 'button', onClick: leaveDialog }, icon('logout', 16), 'Leave this family')));
    } catch (e) {
      body.replaceChildren(h('p', { class: 'muted small' }, e.message));
    }
  }
  load();
  return card;
}

/** Which emails to send. Off by default; password-reset mail is separate and always works when email is set up. */
export function emailCard() {
  const body = h('div', { class: 'stack' }, h('div', { class: 'skeleton', style: { height: '56px' } }));
  const card = h('section', { class: 'card', id: 'email' }, h('h2', { class: 'card-title' }, 'Email'), body);

  async function load() {
    try {
      const d = await api.get('/email');
      if (!d.available) {
        body.replaceChildren(h('p', { class: 'text-2' }, 'Email isn’t set up on this site yet, so Nestly can’t send alerts or password-reset links. Whoever runs the site can turn it on (the README explains how).'));
        return;
      }
      let prefs = { alerts: d.alerts, weekly: d.weekly };
      const row = (key, title, desc) => {
        const sw = switchControl({ checked: prefs[key], label: title });
        sw.input.addEventListener('change', async () => {
          const next = { ...prefs, [key]: sw.input.checked };
          sw.input.disabled = true;
          try {
            await api.put('/email', next);
            prefs = next;
            toast(next[key] ? 'Turned on' : 'Turned off');
          } catch (e) {
            sw.input.checked = prefs[key];
            toast(e.message, { tone: 'error' });
          } finally {
            sw.input.disabled = false;
          }
        });
        return h('div', { class: 'control' }, h('div', null, h('b', null, title), h('div', { class: 'desc' }, desc)), sw.el);
      };
      const test = h('button', { class: 'btn btn-sm', type: 'button' }, icon('mail', 16), 'Send me a test email');
      test.addEventListener('click', async () => {
        setBusy(test, true);
        try {
          await api.post('/email/test', {});
          toast(`Sent to ${d.email}`, { emoji: '📬' });
        } catch (e) {
          toast(e.message, { tone: 'error' });
        } finally {
          setBusy(test, false);
        }
      });
      body.replaceChildren(
        h('p', { class: 'small muted' }, `Messages go to ${d.email}. Nestly also emails you if you forget your password, or when it changes.`),
        row('alerts', 'Alerts', 'A kid asks for money or finishes a chore, an allowance can’t be paid, or a chore is overdue. At most a few an hour.'),
        row('weekly', 'Weekly summary', 'On Mondays: how last week went for each kid.'),
        h('div', null, test));
    } catch (e) {
      body.replaceChildren(h('p', { class: 'muted small' }, e.message));
    }
  }
  load();
  return card;
}
