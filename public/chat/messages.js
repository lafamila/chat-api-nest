import { errorText } from './api.js';
import { historyPage, matches, mergeMessages, newerReceipt, outgoing, peerOf, visibleIncoming } from './model.js';
import { $, avatar, button, clock, count, dayLabel, el, empty, feedback, icon, identity,
  loading, notice, pressed, recent, stamp } from './ui.js';

const mobile = matchMedia('(max-width: 760px)');

export function setupMessages(state, request, actions) {
  const ownId = state.account.id;
  const list = $('conversations');
  const history = $('history');
  const input = $('body');
  const search = $('conversationSearch');
  const drafts = new Map();
  const outbox = new Map();
  const readReceipts = new Map();
  let current, readTimer;
  let unreadOnly = false;
  let pinned = true;

  function rememberReceipt(peerId, marker) {
    const previous = readReceipts.get(peerId);
    const next = newerReceipt(previous, marker);
    if (next === previous) return false;
    readReceipts.set(peerId, next);
    return true;
  }

  function preview(conversation) {
    const { peer, latestMessage, unreadCount } = conversation;
    const pending = [...(outbox.get(peer.id)?.values() || [])].at(-1);
    const draft = drafts.get(peer.id);
    const row = button('', null, () => open(peer), 'conversation', peer.name);
    row.dataset.peer = peer.id;
    if (current?.peer.id === peer.id) row.setAttribute('aria-current', 'true');
    const presence = state.presence.get(peer.id);
    const top = el('span', 'line', el('strong', 'truncate', peer.name));
    if (latestMessage) top.append(el('time', '', recent(latestMessage.createdAt)));
    const text = el('span', 'truncate preview');
    if (pending) text.append(el('b', pending.error ? 'warning' : '', pending.error ? '전송 실패  ' : '전송 중  '), pending.payload.body);
    else if (draft && current?.peer.id !== peer.id) text.append(el('b', '', '작성 중  '), draft);
    else if (latestMessage) text.textContent = latestMessage.body;
    else text.textContent = '새 대화';
    const bottom = el('span', 'line', text);
    if (unreadCount) {
      const badge = el('span', 'badge');
      count(badge, unreadCount);
      bottom.append(badge);
      row.setAttribute('aria-label', peer.name + ', 안 읽은 메시지 ' + unreadCount + '개');
    }
    row.append(avatar(peer, presence), el('span', 'summary', top, bottom));
    return row;
  }

  function renderList() {
    if (!state.loaded) {
      list.replaceChildren(loading());
      return;
    }
    const all = state.conversations;
    count($('chatCount'), all.reduce((sum, item) => sum + item.unreadCount, 0));
    count($('unreadCount'), all.filter(item => item.unreadCount).length);
    const rows = all.filter(({ peer, latestMessage, unreadCount }) =>
      (!unreadOnly || unreadCount) && matches(search.value, peer.name, peer.loginId, latestMessage?.body));
    const focused = list.contains(document.activeElement) && document.activeElement.dataset.peer;
    const nodes = rows.map(preview);
    list.replaceChildren(...nodes);
    if (focused) nodes.find(node => node.dataset.peer === focused)?.focus({ preventScroll: true });
    if (!rows.length) {
      if (search.value || unreadOnly) list.append(empty('Inbox', search.value ? '검색 결과가 없습니다' : '모두 읽었습니다'));
      else list.append(empty('MessageCircle', '아직 대화가 없습니다',
        button('친구 추가', 'UserRoundPlus', actions.invite, 'action primary')));
    }
  }

  function header() {
    if (!current) return;
    const peer = current.peer;
    $('peer').replaceChildren(identity(peer, state.presence.get(peer.id)));
  }

  function visible() {
    return current && state.view === 'chats' && !document.hidden && document.hasFocus()
      && !$('modal').open && history.clientHeight > 0;
  }

  function scheduleRead() {
    clearTimeout(readTimer);
    if (visible()) readTimer = setTimeout(markVisible, 250);
  }

  async function markVisible() {
    const thread = current;
    if (!visible() || thread.reading || !thread.loaded) return;
    const conversation = state.conversations.find(item => item.peer.id === thread.peer.id);
    if (!conversation?.unreadCount) return;
    const message = visibleIncoming(history, thread);
    if (!message) return;
    thread.reading = true;
    try {
      await request('/conversations/' + encodeURIComponent(thread.peer.id) + '/read', 'POST',
        { messageId: message.id });
      thread.marked = BigInt(message.sequence);
      if (thread !== current) return;
      const liveRow = state.conversations.find(item => item.peer.id === thread.peer.id);
      if (liveRow?.latestMessage?.id === message.id) {
        liveRow.unreadCount = 0;
        renderList();
      } else {
        actions.refreshConversations();
      }
      scheduleRead();
    } catch (error) {
      if (thread === current) feedback($('historyError'), '읽음 표시 실패. ' + errorText(error), () => {
        feedback($('historyError'));
        scheduleRead();
      });
    } finally {
      thread.reading = false;
    }
  }

  function bubble(message, grouped, pending) {
    const mine = message.senderAccountId === ownId;
    const row = el('div', 'message ' + (mine ? 'mine' : 'theirs') + (grouped ? ' grouped' : ''));
    if (!mine) {
      if (!grouped) row.append(avatar(current.peer));
      row.dataset.incoming = message.id;
    }
    const meta = el('span', 'meta');
    if (pending?.error) {
      meta.append(el('span', 'warning', pending.error),
        button('다시 보내기', 'RotateCcw', () => send(current.peer.id, pending), 'action quiet'),
        button('', 'Trash2', () => {
          current.pending.delete(pending.payload.clientMessageId);
          paint();
          renderList();
        }, 'tool', '실패한 메시지 삭제'));
      row.classList.add('failed');
    } else if (pending) {
      meta.append(icon('Clock3'), '전송 중');
    } else {
      const sent = el('time', '', clock(message.createdAt));
      sent.title = stamp(message.createdAt);
      sent.dateTime = message.createdAt;
      const marker = readReceipts.get(current.peer.id);
      if (mine && marker?.messageId === message.id && marker.sequence === message.sequence) meta.append('읽음');
      meta.append(sent);
    }
    const text = el('p', 'bubble', message.body);
    text.dir = 'auto';
    row.append(el('span', 'sr', mine ? '나' : current.peer.name), text, meta);
    return row;
  }

  function toBottom() {
    history.scrollTop = history.scrollHeight;
    pinned = true;
    $('jump').hidden = true;
    scheduleRead();
  }

  function paint(messages = [], mode = 'live') {
    const thread = current;
    const beforeHeight = history.scrollHeight;
    const beforeTop = history.scrollTop;
    const sorted = mergeMessages(thread, messages, ownId);
    const nodes = [];
    let previous, date;
    for (const message of sorted) {
      const label = dayLabel(message.createdAt);
      if (label !== date) {
        nodes.push(el('div', 'date', label));
        date = label;
        previous = undefined;
      }
      const grouped = previous?.senderAccountId === message.senderAccountId
        && Date.parse(message.createdAt) - Date.parse(previous.createdAt) < 120000;
      nodes.push(bubble(message, grouped));
      previous = message;
    }
    for (const pending of thread.pending.values()) {
      nodes.push(bubble({ ...pending.payload, senderAccountId: ownId }, false, pending));
    }
    if (!nodes.length && thread.loaded) {
      const peer = thread.peer;
      nodes.push(el('div', 'center intro', avatar(peer), el('strong', '', peer.name),
        peer.loginId && el('span', '', '@' + peer.loginId)));
    }
    const older = $('earlier');
    older.replaceChildren();
    if (thread.cursor) {
      const load = button(thread.older ? '불러오는 중…' : '이전 메시지', 'ChevronUp',
        () => fetchHistory(thread, true), 'action quiet');
      load.disabled = thread.older;
      older.append(load);
    }
    $('messages').replaceChildren(...nodes);
    if (mode === 'older') {
      history.scrollTop = beforeTop + history.scrollHeight - beforeHeight;
    } else if (mode === 'receipt') {
      history.scrollTop = beforeTop;
    } else if (mode === 'open' || pinned) {
      toBottom();
    } else {
      history.scrollTop = beforeTop;
      $('jump').hidden = false;
    }
    scheduleRead();
  }

  async function fetchHistory(thread, older = false) {
    if (older && (!thread.cursor || thread.older)) return;
    if (!older && thread.fetching) {
      thread.again = true;
      return;
    }
    if (older) {
      thread.older = true;
      $('earlier').firstElementChild.disabled = true;
    } else {
      thread.fetching = true;
      if (!thread.loaded) $('messages').replaceChildren(loading());
    }
    feedback($('historyError'));
    try {
      const page = await historyPage(request, thread.peer.id, older
        ? { cursor: thread.cursor } : { anchor: thread.anchor });
      if (thread !== current) return;
      rememberReceipt(thread.peer.id, page.peerRead);
      const initial = !thread.loaded;
      if (older || !thread.anchor) thread.cursor = page.nextCursor;
      if (!older) thread.anchor = page.messages[0]?.id;
      thread.loaded = true;
      if (older) thread.older = false;
      paint(page.messages, older ? 'older' : initial ? 'open' : 'live');
      renderList();
    } catch (error) {
      if (thread !== current) return;
      if (error.status === 403 || error.status === 404) {
        forget(thread.peer.id);
        actions.refresh();
        notice('이 대화에 접근할 수 없습니다.');
        return;
      }
      if (!thread.loaded) $('messages').replaceChildren();
      if (older && $('earlier').firstElementChild) $('earlier').firstElementChild.disabled = false;
      feedback($('historyError'), '메시지 조회 실패. ' + errorText(error), () => fetchHistory(thread, older));
    } finally {
      if (older) thread.older = false;
      else {
        thread.fetching = false;
        if (thread === current && thread.again) {
          thread.again = false;
          fetchHistory(thread);
        }
      }
    }
  }

  function receive(message) {
    const peerId = peerOf(message, ownId);
    if (!peerId) return;
    const row = state.conversations.find(item => item.peer.id === peerId);
    if (!row) {
      actions.refreshConversations();
      return;
    }
    const acknowledged = message.senderAccountId === ownId && outbox.get(peerId)?.delete(message.clientMessageId);
    if (!row.latestMessage || BigInt(row.latestMessage.sequence) < BigInt(message.sequence)) {
      row.latestMessage = message;
      if (message.senderAccountId !== ownId) row.unreadCount++;
      state.conversations = [row, ...state.conversations.filter(item => item !== row)];
    } else if (!acknowledged && current?.messages.has(message.id)) return;
    renderList();
    if (current?.peer.id === peerId && !current.messages.has(message.id)) {
      paint([message]);
      if (visible() && message.senderAccountId === peerId) {
        $('announcement').textContent = current.peer.name + ': ' + message.body;
      }
    }
  }

  async function send(peerId, pending) {
    if (pending.busy) return;
    pending.busy = true;
    pending.error = null;
    if (current?.peer.id === peerId) paint();
    renderList();
    try {
      const sent = await request('/messages', 'POST', pending.payload);
      receive(sent);
    } catch (error) {
      pending.error = errorText(error);
      if (!outbox.get(peerId)?.has(pending.payload.clientMessageId)) return;
      if (current?.peer.id === peerId) paint();
      renderList();
    } finally {
      pending.busy = false;
    }
  }

  function updateInput() {
    if (!current) return;
    const text = input.value;
    if (text) drafts.set(current.peer.id, text);
    else drafts.delete(current.peer.id);
    $('send').disabled = !text.trim();
    $('length').hidden = text.length < 3500;
    $('length').textContent = text.length + '/4000';
    input.rows = 1;
    const lineHeight = parseFloat(getComputedStyle(input).lineHeight);
    input.rows = Math.min(5, Math.max(1, Math.ceil(input.scrollHeight / lineHeight)));
  }

  function open(peer) {
    if (!outbox.has(peer.id)) outbox.set(peer.id, new Map());
    current = { peer, pending: outbox.get(peer.id), messages: new Map(), marked: 0n };
    $('welcome').hidden = true;
    $('detail').hidden = false;
    $('app').classList.add('in-thread');
    $('earlier').replaceChildren();
    $('announcement').textContent = '';
    $('jump').hidden = true;
    pinned = true;
    header();
    renderList();
    input.value = drafts.get(peer.id) || '';
    updateInput();
    if (mobile.matches) {
      if (!window.history.state?.chatDetail) window.history.pushState({ chatDetail: true }, '');
      $('back').focus({ preventScroll: true });
    }
    fetchHistory(current);
  }

  function close() {
    const id = current?.peer.id;
    current = undefined;
    $('app').classList.remove('in-thread');
    $('detail').hidden = true;
    $('welcome').hidden = false;
    $('messages').replaceChildren();
    $('announcement').textContent = '';
    $('peer').replaceChildren();
    input.value = '';
    renderList();
    if (mobile.matches) {
      const row = [...list.children].find(node => node.dataset.peer === id);
      (row || $('compose')).focus({ preventScroll: true });
    }
  }

  function forget(id) {
    outbox.delete(id);
    drafts.delete(id);
    readReceipts.delete(id);
    state.conversations = state.conversations.filter(row => row.peer.id !== id);
    if (current?.peer.id === id) close();
    else renderList();
  }

  function reconcile(backfill = false) {
    const rows = state.conversations;
    let receiptChanged = false;
    for (const row of rows) {
      if (rememberReceipt(row.peer.id, row.peerRead) && row.peer.id === current?.peer.id) receiptChanged = true;
    }
    if (current) {
      const row = rows.find(item => item.peer.id === current.peer.id);
      if (!row) forget(current.peer.id);
      else {
        current.peer = row.peer;
        if (row.latestMessage && BigInt(row.latestMessage.sequence) <= current.marked) row.unreadCount = 0;
      }
    }
    if (state.loaded && state.view === 'chats' && !mobile.matches && !current && rows.length) {
      open(rows[0].peer);
      return;
    }
    renderList();
    header();
    if (receiptChanged && current?.loaded) paint([], 'receipt');
    if (current && state.view === 'chats') {
      if (backfill) fetchHistory(current);
      scheduleRead();
    }
    if (!current) {
      $('welcome').replaceChildren(!state.loaded ? loading() : empty('MessagesSquare',
        state.friends.length ? '대화 시작' : '아직 친구가 없습니다',
        state.friends.length ? button('새 대화', 'SquarePen', actions.compose, 'action primary')
          : button('친구 추가', 'UserRoundPlus', actions.invite, 'action primary')));
    }
  }

  function receipt(data) {
    if (data.peerAccountId !== ownId || !data.accountId || data.accountId === ownId) return;
    const thread = current?.peer.id === data.accountId ? current : undefined;
    const sent = thread?.messages.get(data.messageId);
    if (sent && (sent.senderAccountId !== ownId || (data.sequence && data.sequence !== sent.sequence))) return;
    const marker = { messageId: data.messageId, sequence: data.sequence ?? sent?.sequence };
    if (rememberReceipt(data.accountId, marker) && thread?.loaded) paint([], 'receipt');
  }

  $('composer').onsubmit = event => {
    event.preventDefault();
    if (!current) return;
    const payload = outgoing(current.peer.id, input.value);
    if (!payload) return;
    const pending = { payload };
    current.pending.set(payload.clientMessageId, pending);
    input.value = '';
    updateInput();
    input.focus({ preventScroll: true });
    send(current.peer.id, pending);
  };
  input.oninput = updateInput;
  input.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey) return;
    if (mobile.matches && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    $('composer').requestSubmit();
  };
  $('compose').onclick = actions.compose;
  $('more').onclick = () => actions.manage(current.peer);
  $('back').onclick = () => {
    if (window.history.state?.chatDetail) window.history.back();
    else close();
  };
  window.addEventListener('popstate', () => {
    if (current && mobile.matches && !window.history.state?.chatDetail) close();
  });
  mobile.addEventListener('change', () => {
    if (mobile.matches && current && state.view === 'chats') close();
    else reconcile();
    updateInput();
  });
  search.oninput = renderList;
  for (const id of ['all', 'unread']) {
    $(id).onclick = () => {
      unreadOnly = id === 'unread';
      pressed($('all'), !unreadOnly);
      pressed($('unread'), unreadOnly);
      renderList();
    };
  }
  $('jump').onclick = toBottom;
  history.addEventListener('scroll', () => {
    pinned = history.scrollHeight - history.scrollTop - history.clientHeight < 40;
    $('jump').hidden = pinned;
    scheduleRead();
  }, { passive: true });
  new ResizeObserver(() => {
    if (history.clientHeight && pinned) toBottom();
  }).observe(history);
  window.addEventListener('focus', scheduleRead);
  document.addEventListener('visibilitychange', scheduleRead);
  $('modal').addEventListener('close', scheduleRead);
  return { open, forget, reconcile, receive, receipt };
}
