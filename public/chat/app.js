import { createApi, errorText, listen } from './api.js';
import { setupAdmin } from './admin.js';
import { setupMessages } from './messages.js';
import { reconcileConversations } from './model.js';
import { setupSocial } from './social.js';
import { $, avatar, button, dialog, el, feedback, icon, identity, loading,
  notice, presenceLabels, pressed, setBusy } from './ui.js';

for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));

let disconnect, expiry;
let leaving = false;
const tab = typeof BroadcastChannel === 'function' ? new BroadcastChannel('chat-session') : null;
function leave(path = '/login?expired=1') {
  if (leaving) return;
  leaving = true;
  clearTimeout(expiry);
  disconnect?.();
  if (path === '/login?loggedOut=1') tab?.postMessage('check');
  tab?.close();
  $('modal').close();
  $('app').hidden = true;
  $('app').replaceChildren();
  $('boot').replaceChildren(loading());
  $('boot').hidden = false;
  location.replace(path);
}
const { me, request, events } = createApi(leave);

function accountMenu(state) {
  const profile = $('profile');
  function render() {
    const { account, preference } = state;
    const label = presenceLabels[preference] || '상태 설정';
    profile.setAttribute('aria-label', account.name + ', ' + label + ', 계정 메뉴');
    profile.replaceChildren(avatar(account, preference),
      el('span', 'person', el('strong', 'truncate', account.name), el('span', '', label)), icon('ChevronDown'));
  }
  profile.onclick = () => {
    const choices = el('div', 'menu');
    const logout = button('로그아웃', 'LogOut', async () => {
      if (state.loggingOut) return;
      state.loggingOut = true;
      setBusy(logout, true);
      try {
        const result = await request('/web/logout', 'POST', {});
        if (result.ok) leave('/login?loggedOut=1');
        else throw new Error('Logout failed');
      } catch (cause) {
        state.loggingOut = false;
        feedback(error, '로그아웃 실패. ' + errorText(cause));
        setBusy(logout, false);
      }
    }, 'menu-item');
    const error = dialog('내 계정', identity(state.account),
      el('h3', '', '접속 상태'), choices, logout);
    for (const [status, symbol] of [['online', 'CircleDot'], ['away', 'Moon'], ['invisible', 'EyeOff']]) {
      const choice = button(presenceLabels[status], symbol, async () => {
        choices.inert = true;
        setBusy(choice, true);
        try {
          const value = await request('/presence/preference', 'PATCH', { status });
          state.preference = value.status;
          render();
          if (error.isConnected) $('modal').close();
          notice('접속 상태: ' + presenceLabels[state.preference]);
        } catch (cause) {
          feedback(error, errorText(cause));
        } finally {
          choices.inert = false;
          setBusy(choice, false);
        }
      }, 'menu-item');
      pressed(choice, state.preference === status);
      if (state.preference === status) choice.append(icon('Check'));
      choices.append(choice);
    }
  };
  render();
  return render;
}

function start(session) {
  const state = {
    account: session.account, preference: session.presencePreference, loaded: false,
    conversations: [], friends: [], incoming: [], outgoing: [], blocks: [], presence: new Map(),
  };
  const admin = session.isSuperAdmin === true ? setupAdmin(request) : null;
  const renderProfile = accountMenu(state);
  const messages = setupMessages(state, request, {
    compose: () => social.compose(), invite: () => social.invite(), manage: peer => social.manage(peer),
    refresh, refreshConversations,
  });
  const social = setupSocial(state, request, {
    start(peer) { navigate('chats', peer); },
    requests() { navigate('friends'); social.select('requests'); },
    forget, refresh,
  });
  let refreshId = 0;
  let conversationId = 0;

  function forget(id) {
    ++refreshId;
    ++conversationId;
    state.friends = state.friends.filter(peer => peer.id !== id);
    state.presence.delete(id);
    messages.forget(id);
    social.render();
  }

  function failed(error) {
    feedback($('loadError'), '목록 조회 실패. ' + errorText(error), refresh);
  }

  async function refreshConversations() {
    const id = ++conversationId;
    try {
      const result = await request('/conversations');
      if (id !== conversationId) return;
      state.conversations = reconcileConversations(result.conversations, state.conversations);
      messages.reconcile();
    } catch (error) {
      if (id === conversationId) failed(error);
    }
  }

  async function refresh() {
    if (state.loggingOut || leaving) return;
    const id = ++refreshId;
    const conversations = ++conversationId;
    feedback($('loadError'));
    try {
      const [people, requests, blocked, status, chats] = await Promise.all([
        request('/friends'), request('/friend-requests'), request('/blocks'),
        request('/presence'), request('/conversations'),
      ]);
      if (id !== refreshId) return;
      for (const peer of state.friends) {
        if (!people.friends.some(item => item.id === peer.id)) messages.forget(peer.id);
      }
      state.friends = people.friends;
      state.incoming = requests.incoming;
      state.outgoing = requests.outgoing;
      state.blocks = blocked.blocks;
      state.presence = new Map(status.presence.map(item => [item.accountId, item.status]));
      if (conversations === conversationId) {
        state.conversations = reconcileConversations(chats.conversations, state.conversations);
      }
      state.loaded = true;
      social.render();
      messages.reconcile(true);
    } catch (error) {
      if (id === refreshId) failed(error);
    }
  }

  async function checkSession() {
    if (state.loggingOut || leaving) return false;
    try {
      const value = await me();
      if (value.isSuperAdmin !== session.isSuperAdmin) return leave();
      if (value.presencePreference) state.preference = value.presencePreference;
      renderProfile();
      return true;
    } catch {
      return false; // HTTP 401 redirects; transient failures retry with the stream.
    }
  }

  let refreshTimer;
  function event(type, data) {
    if (state.loggingOut || leaving) return;
    switch (type) {
      case 'ready':
        $('connection').hidden = true;
        clearTimeout(refreshTimer);
        refresh();
        break;
      case 'message.created':
        messages.receive(data);
        break;
      case 'conversation.read':
        messages.receipt(data);
        break;
      case 'presence.changed':
        state.presence.set(data.accountId, data.status);
        messages.reconcile();
        social.render();
        break;
      case 'heartbeat':
      case 'extension.event':
        break;
      default:
        if (type === 'friend.removed' || type === 'relationship.blocked') forget(data.accountId);
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(refresh, 180);
    }
  }

  function navigate(view, peer) {
    if (view === 'admin' && !admin) return;
    if (state.view !== view || peer) $('notice').hidden = true;
    state.view = view;
    for (const [name, nav] of [['chats', 'navChats'], ['friends', 'navFriends'], ['admin', 'navAdmin']]) {
      $(name).hidden = name !== view;
      if (view === name) $(nav).setAttribute('aria-current', 'page');
      else $(nav).removeAttribute('aria-current');
    }
    $('app').dataset.view = view;
    document.title = { chats: '대화', friends: '친구', admin: '서비스 관리' }[view] + ' | Chat';
    if (view === 'admin') {
      admin();
      return;
    }
    if (!disconnect) {
      refreshTimer = setTimeout(refresh, 1200);
      disconnect = listen(events, event, () => {
        $('connection').hidden = false;
        $('connection').textContent = '실시간 연결을 복구하는 중…';
      }, checkSession);
    }
    if (view === 'friends') social.render();
    else if (peer) messages.open(peer);
    else messages.reconcile(true);
  }

  $('navChats').onclick = () => navigate('chats');
  $('navFriends').onclick = () => navigate('friends');
  $('navAdmin').onclick = () => navigate('admin');
  $('navAdmin').hidden = !admin;
  $('boot').hidden = true;
  $('app').hidden = false;
  expiry = setTimeout(() => leave(), Math.max(0, Date.parse(session.expiresAt) - Date.now()));
  navigate(admin ? 'admin' : 'chats');
  tab?.addEventListener('message', () => void checkSession());
  tab?.postMessage('check');

  let hiddenAt;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (Date.now() - hiddenAt > 10000 && !leaving) {
      checkSession().then(valid => { if (valid && disconnect) refresh(); });
    }
  });
  window.addEventListener('beforeunload', () => disconnect?.());
  window.addEventListener('pagehide', () => { tab?.close(); disconnect?.(); });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
}

async function boot() {
  $('boot').replaceChildren(loading());
  try {
    start(await me());
  } catch (error) {
    if (!leaving) $('boot').replaceChildren(el('p', '', errorText(error)), button('다시 시도', 'RefreshCw', boot));
  }
}
boot();
