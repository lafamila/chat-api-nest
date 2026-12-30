import { errorText } from './api.js';
import { matches } from './model.js';
import { $, button, count, dialog, el, empty, feedback, icon, identity, loading,
  notice, pressed, setBusy, stamp } from './ui.js';

export function setupSocial(state, request, actions) {
  const modal = $('modal');
  const search = $('friendSearch');
  const list = $('people');
  const tabs = ['people', 'requests', 'blocked'];
  let tab = 'people';
  const pending = new Set();

  function start(peer) {
    modal.close();
    actions.start(peer);
  }

  async function change(control, peer, path, success, { method = 'POST', body, forget, error } = {}) {
    if (pending.has(peer.id)) return;
    pending.add(peer.id);
    setBusy(control, true);
    const target = error || el('div');
    if (!error) {
      target.setAttribute('role', 'alert');
      control.closest('.person-row').after(target);
    }
    feedback(target);
    try {
      await request(path, method, body);
      if (forget) actions.forget(peer.id);
      if (error?.isConnected) modal.close();
      notice(success);
      await actions.refresh();
    } catch (cause) {
      if (target.isConnected) feedback(target, errorText(cause));
      else notice(errorText(cause));
      if (cause.status === 409 || cause.status === 404) actions.refresh();
    } finally {
      pending.delete(peer.id);
      setBusy(control, false);
    }
  }

  function confirm(peer, action) {
    const id = encodeURIComponent(peer.id);
    const [label, description, path, success] = {
      block: ['차단', '친구 관계와 대기 중인 요청이 취소되고 메시지와 접속 상태가 차단됩니다.', '/blocks', '차단했습니다.'],
      unblock: ['차단 해제', '친구 관계는 자동으로 복구되지 않습니다.', '/blocks/' + id, '차단을 해제했습니다.'],
      remove: ['친구 삭제', '다시 친구가 되기 전까지 대화와 접속 상태를 볼 수 없습니다.', '/friends/' + id, '친구를 삭제했습니다.'],
    }[action];
    const ok = button(label, null, event => change(event.currentTarget, peer, path, success, {
      method: action === 'block' ? 'POST' : 'DELETE', body: action === 'block' ? { accountId: peer.id } : undefined,
      forget: action !== 'unblock', error,
    }), 'action ' + (action === 'unblock' ? 'primary' : 'danger'));
    const error = dialog(label, identity(peer), el('p', 'description', description),
      el('div', 'dialog-actions', button('취소', null, () => modal.close()), ok));
  }

  function manage(peer) {
    dialog('친구 관리', identity(peer, state.presence.get(peer.id)),
      el('div', 'menu',
        button('친구 삭제', 'UserRoundMinus', () => confirm(peer, 'remove'), 'menu-item'),
        button('차단', 'Ban', () => confirm(peer, 'block'), 'menu-item warning')));
  }

  function person(peer, controls, date) {
    return el('div', 'person-row', el('div', 'person-main',
      identity(peer, state.presence.get(peer.id)), date && el('time', '', stamp(date))),
    el('div', 'row-actions', ...controls));
  }

  function friend(peer) {
    return person(peer, [
      button('대화', 'MessageCircle', () => start(peer), 'action secondary', peer.name + ' 대화'),
      button('', 'Ellipsis', () => manage(peer), 'tool', peer.name + ' 친구 관리'),
    ]);
  }

  function requestRow(item, incoming) {
    const peer = incoming ? item.requester : item.recipient;
    const action = (name, label, success) => button(label, null, event =>
      change(event.currentTarget, peer, '/friend-requests/' + encodeURIComponent(item.id) + '/' + name, success, { body: {} }),
    name === 'accept' ? 'action primary' : 'action secondary', peer.name + ' ' + label);
    return person(peer, incoming
      ? [action('accept', '수락', '친구가 되었습니다.'), action('reject', '거절', '요청을 거절했습니다.'),
        button('', 'Ban', () => confirm(peer, 'block'), 'tool', peer.name + ' 차단')]
      : [action('cancel', '요청 취소', '보낸 요청을 취소했습니다.')], item.createdAt);
  }

  function render() {
    if (!state.loaded) return list.replaceChildren(loading());
    const { friends, incoming, outgoing, blocks } = state;
    count($('requestCount'), incoming.length);
    count($('friendsCount'), friends.length);
    count($('incomingCount'), incoming.length);
    for (const key of tabs) pressed($(key + 'Tab'), key === tab);
    const include = peer => matches(search.value, peer.name, peer.loginId);
    const nodes = [];
    if (tab === 'people') {
      nodes.push(...friends.filter(include).map(friend));
    } else if (tab === 'blocked') {
      nodes.push(...blocks.filter(include).map(peer => person(peer, [
        button('차단 해제', null, () => confirm(peer, 'unblock'), 'action secondary', peer.name + ' 차단 해제'),
      ], peer.createdAt)));
    } else {
      for (const [label, items, received] of [['받은 요청', incoming, true], ['보낸 요청', outgoing, false]]) {
        const rows = items.filter(item => include(received ? item.requester : item.recipient));
        if (rows.length) nodes.push(el('h3', '', label + ' ' + rows.length), ...rows.map(item => requestRow(item, received)));
      }
    }
    if (!nodes.length) {
      const title = { people: '아직 친구가 없습니다', requests: '대기 중인 요청이 없습니다', blocked: '차단한 사람이 없습니다' };
      nodes.push(empty('Users', search.value ? '검색 결과가 없습니다' : title[tab]));
    }
    list.replaceChildren(...nodes);
  }

  function searchField(label) {
    const input = el('input');
    input.type = 'search';
    input.maxLength = 100;
    input.autocomplete = 'off';
    input.placeholder = label;
    input.setAttribute('aria-label', label);
    return { input, field: el('label', 'search', icon('Search'), input) };
  }

  function compose() {
    const { input, field } = searchField('친구 검색');
    const results = el('div', 'chooser scroll');
    function update() {
      const friends = state.friends.filter(peer => matches(input.value, peer.name, peer.loginId));
      results.replaceChildren(...friends.map(peer => {
        const option = button('', null, () => start(peer), 'menu-item', peer.name + ' 대화');
        option.append(identity(peer, state.presence.get(peer.id)), icon('MessageCircle'));
        return option;
      }));
      if (!friends.length) results.append(empty('Users', input.value ? '검색 결과가 없습니다' : '아직 친구가 없습니다'));
    }
    input.oninput = update;
    update();
    dialog('새 대화', field, results, button('친구 추가', 'UserRoundPlus', invite, 'action secondary'));
    input.focus();
  }

  function invite() {
    const { input, field } = searchField('정확한 아이디');
    input.required = true;
    const mode = el('select');
    mode.setAttribute('aria-label', '친구 검색 기준');
    mode.add(new Option('아이디', 'loginId'));
    mode.add(new Option('이름', 'name'));
    const submit = button('', 'Search', () => {}, 'tool primary', '검색');
    submit.type = 'submit';
    const form = el('form', 'lookup', mode, field, submit);
    const results = el('div', 'lookup-results scroll');
    results.setAttribute('aria-live', 'polite');
    const error = dialog('친구 추가', form, results);
    mode.onchange = () => {
      input.placeholder = mode.value === 'loginId' ? '정확한 아이디' : '정확한 이름';
      input.setAttribute('aria-label', input.placeholder);
      input.value = '';
      results.replaceChildren();
      input.focus();
    };
    form.onsubmit = async event => {
      event.preventDefault();
      const value = input.value.trim();
      if (!value || submit.disabled) return;
      setBusy(submit, true);
      mode.disabled = input.readOnly = true;
      feedback(error);
      results.replaceChildren(loading());
      try {
        const query = new URLSearchParams({ [mode.value]: value });
        const { accounts } = await request('/accounts/lookup?' + query);
        results.replaceChildren();
        for (const peer of accounts) {
          const existing = state.friends.some(item => item.id === peer.id);
          const received = state.incoming.some(item => item.requester.id === peer.id);
          const sent = state.outgoing.some(item => item.recipient.id === peer.id);
          if (existing) {
            results.append(person(peer, [button('대화', 'MessageCircle', () => start(peer))]));
          } else if (sent || received) {
            results.append(person(peer, [button(sent ? '보낸 요청' : '받은 요청', null, () => {
              modal.close();
              actions.requests();
            })]));
          } else {
            const inviteButton = button('친구 요청', 'UserRoundPlus', event =>
              change(event.currentTarget, peer, '/friend-requests', '친구 요청을 보냈습니다.',
                { body: { accountId: peer.id }, error }), 'action primary', peer.name + ' 친구 요청');
            results.append(person(peer, [inviteButton,
              button('', 'Ban', () => confirm(peer, 'block'), 'tool', peer.name + ' 차단')]));
          }
        }
        if (!accounts.length) results.append(empty('Search', '일치하는 계정이 없습니다'));
      } catch (cause) {
        results.replaceChildren();
        feedback(error, errorText(cause), () => form.requestSubmit());
      } finally {
        mode.disabled = input.readOnly = false;
        setBusy(submit, false);
      }
    };
    input.focus();
  }

  function select(key) {
    tab = key;
    search.value = '';
    render();
  }
  for (const key of tabs) $(key + 'Tab').onclick = () => select(key);
  search.oninput = render;
  $('invite').onclick = invite;
  return { render, select, compose, invite, manage };
}
