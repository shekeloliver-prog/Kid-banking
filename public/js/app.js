import { h } from './dom.js';
import { api } from './api.js';
import { state, setCounts, buildParentShell, buildKidShell, clearStateListeners } from './shell.js';
import { renderAuth } from './views/auth.js';
import { renderCardGate } from './views/card-gate.js';
import { toast, confetti } from './ui.js';
import { applyTheme } from './theme.js';
import { parentRoutes } from './views/parent/index.js';
import { kidRoutes } from './views/kid/index.js';

const app = document.getElementById('app');
let current = null; // { shell, view }
let pollTimer = null;

function compile(table) {
  return table.map(([pattern, view]) => {
    const keys = [];
    const regex = new RegExp('^' + pattern.replace(/:([a-z]+)/gi, (_, k) => (keys.push(k), '([^/]+)')) + '/?$');
    return { regex, keys, view };
  });
}

function navigate() {
  if (!current) return;
  const path = (location.hash.slice(1) || '/').split('?')[0];
  for (const r of current.routes) {
    const m = r.regex.exec(path);
    if (!m) continue;
    let params;
    try {
      params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    } catch {
      break; // a malformed address like #/learn/% is treated as "not found"
    }
    current.view = r.view(params);
    current.shell.host.replaceChildren(current.view.el);
    current.shell.setActive(path);
    window.scrollTo(0, 0);
    return;
  }
  location.replace('#/');
}

/** A real-money family with no card yet sees only the card screen (a kid sees "ask your parent"). */
function mountCardGate({ user }) {
  stopPolling();
  current = null;
  state.user = user;
  clearStateListeners();
  app.replaceChildren(
    renderCardGate({
      user,
      onLogout: logout,
      onReady: async () => {
        try {
          mountApp({ ...(await api.get('/me')), pending: 0 });
        } catch (err) {
          toast(err.message, { tone: 'error' });
        }
      },
    }),
  );
}

function mountApp({ user, unread, pending }) {
  if (user.needsCard) return mountCardGate({ user });
  state.user = user;
  clearStateListeners(); // only the shell we're about to build should hear about changes
  setCounts({ unread, pending });
  const shell = user.role === 'parent' ? buildParentShell(user, logout) : buildKidShell(user, logout);
  current = { shell, routes: compile(user.role === 'parent' ? parentRoutes : kidRoutes), view: null };
  app.replaceChildren(shell.el);
  navigate();
  startPolling();
}

function showAuth(notice, opts = {}) {
  stopPolling();
  current = null;
  state.user = null;
  clearStateListeners();
  document.title = 'Nestly – family banking';
  app.replaceChildren(renderAuth({ notice, ...opts, onAuthed: (me) => { location.hash = '#/'; mountApp(me); } }));
}

async function logout() {
  try {
    await api.post('/auth/logout');
  } catch {
    /* already signed out */
  }
  showAuth();
}

// Quietly check for new notifications; reload the page the person is on when something arrives.
async function poll() {
  if (!state.user || document.hidden) return;
  try {
    const me = await api.get('/me');
    const before = state.unread;
    setCounts({ unread: me.unread, pending: me.pending });
    if (me.unread > before) {
      const { items } = await api.get('/notifications');
      const latest = items.find((n) => !n.read);
      if (latest) {
        toast(latest.title, { emoji: latest.icon });
        if (/^(Level up|Quest complete|New badge)/.test(latest.title)) confetti();
      }
      // Don't reload the page under someone who has a dialog open, active filters or a half-filled card form, or is typing in a box.
      const typing = document.activeElement?.matches?.('input, textarea, select') ?? false;
      if (current?.view?.autoRefresh && !typing && !document.querySelector('dialog[open], [data-keep="true"]')) current.view.refresh({ silent: true });
    }
  } catch {
    /* offline – try again next tick */
  }
}
function startPolling() {
  stopPolling();
  pollTimer = setInterval(poll, 15000);
}
function stopPolling() {
  clearInterval(pollTimer);
}

applyTheme();

/** A one-time message left by the previous page load (e.g. after deleting the account), shown on the sign-in screen. */
function takeNotice() {
  try {
    const notice = sessionStorage.getItem('nestly-notice');
    sessionStorage.removeItem('nestly-notice');
    return notice || undefined;
  } catch {
    return undefined;
  }
}

// Installable + offline-friendly: the worker only handles the app's own files, never /api (see public/sw.js).
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

window.addEventListener('hashchange', navigate);
window.addEventListener('focus', poll);
document.addEventListener('visibilitychange', () => !document.hidden && poll());
window.addEventListener('nestly:signed-out', () => {
  if (state.user) showAuth('Your session ended. Please log in again.');
});

function showSetupProblem(err) {
  stopPolling();
  app.replaceChildren(
    h(
      'div',
      { class: 'loading-screen' },
      h(
        'div',
        { class: 'empty', style: { maxWidth: '460px', padding: '24px' } },
        h('div', { class: 'art', 'aria-hidden': 'true' }, err.code === 'not_configured' ? '🛠️' : '😕'),
        h('h3', null, err.code === 'not_configured' ? 'Nestly isn’t set up yet' : 'Can’t reach Nestly right now'),
        h('p', null, err.message),
        err.status ? h('p', { class: 'tiny muted' }, `Details: ${err.code ?? 'error'} · status ${err.status}`) : null,
        h('button', { class: 'btn btn-primary', onClick: () => location.reload() }, 'Try again'),
      ),
    ),
  );
}

(async function boot() {
  try {
    // The config only decides what the sign-up screen offers, so a hiccup there must not stop the app from starting.
    const [session, config] = await Promise.all([api.get('/session'), api.get('/config').catch(() => null)]);
    state.config = config ?? { payments: { available: false } };
    if (session.user) mountApp(session);
    else {
      // Links people are sent: "#/reset/<token>" from a password-reset email and "#/join/<code>" from a co-parent invite.
      // The part after # never reaches the server. It's cleared from the address bar right away.
      const link = /^#\/(reset|join)\/([A-Za-z0-9_-]{6,100})$/.exec(location.hash);
      if (link) history.replaceState(null, '', `${location.pathname}#/`);
      showAuth(takeNotice(), link ? (link[1] === 'reset' ? { reset: link[2] } : { join: link[2] }) : {});
    }
  } catch (err) {
    // /api/session is public and always answers 200 when the server is healthy, so ANY failure here means the
    // server side isn't working. Say so, rather than showing a sign-in form that can't succeed.
    showSetupProblem(err);
  }
})();
