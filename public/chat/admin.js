import { errorText } from './api.js';
import { canToggle, editable, features, flags, matches, servicePatch } from './model.js';
import { $, button, el, empty, feedback, icon, loading, notice, pressed, setBusy, stamp } from './ui.js';

const keys = Object.keys(features);
const statusLabels = { disabled: '사용 중지', archived: '보관됨' };

export function setupAdmin(request) {
  const drafts = new Map();
  const search = $('serviceSearch');
  const filter = $('serviceFilter');
  const list = $('serviceList');
  const log = $('auditList');
  const error = $('adminError');
  let snapshot, audit;
  let showAudit = false;
  let busy = false;
  let saving;

  function serviceRow(service) {
    const draft = drafts.get(service.id);
    const values = draft || flags(service);
    const readonly = !editable(service);
    const locked = service.builtin || service.serviceKey === 'chat'
      ? '기본 서비스' : statusLabels[service.status] || '읽기 전용';
    const row = el('div', 'service-row' + (draft ? ' dirty' : ''));
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', service.name);
    const name = el('div', 'service-name', el('strong', '', service.name),
      el('span', '', [service.serviceKey, service.category].filter(Boolean).join(' · ')));
    if (readonly) name.append(el('small', 'locked', icon('LockKeyhole'), locked));
    row.append(name);
    for (const key of keys) {
      const toggle = button('', null, () => {
        feedback(error);
        const next = flags({ ...values, [key]: !values[key] });
        const original = flags(service);
        if (keys.some(item => original[item] !== next[item])) {
          drafts.set(service.id, { ...next, revision: service.revision });
        } else {
          drafts.delete(service.id);
        }
        const replacement = serviceRow(service);
        row.replaceWith(replacement);
        replacement.querySelector('[data-key="' + key + '"]').focus({ preventScroll: true });
        updateResults();
      }, 'toggle', service.name + ' ' + features[key]);
      toggle.dataset.key = key;
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-checked', String(values[key]));
      toggle.disabled = busy || !canToggle(service, values, key);
      if (readonly) toggle.title = locked;
      else if (toggle.disabled && !busy) {
        toggle.title = ({ friends: '서비스', extensions: '접속 상태' }[key] || '친구') + ' 사용 필요';
      }
      toggle.append(el('span', 'toggle-label', features[key]), el('span', 'track'));
      row.append(toggle);
    }
    const actions = el('div', 'service-actions');
    if (!readonly) {
      if (draft) {
        const reset = button('', 'RotateCcw', () => {
          feedback(error);
          drafts.delete(service.id);
          render();
        }, 'tool', service.name + ' 변경 취소');
        reset.disabled = busy;
        actions.append(reset);
      }
      const save = button('저장', 'Check', () => load('save', service), 'action primary', service.name + ' 저장');
      setBusy(save, saving === service.id);
      save.disabled = busy || !draft;
      actions.append(save);
    }
    row.append(actions);
    return row;
  }

  function auditRow(item) {
    const changes = keys.filter(key => item.before?.[key] !== item.after?.[key]);
    return el('div', 'audit-row',
      el('strong', '', item.serviceKey),
      el('div', 'changes', ...changes.map(key => el('span', item.after[key] ? 'added' : 'removed',
        features[key] + (item.after[key] ? ' 켬' : ' 끔')))),
      el('div', 'audit-meta', el('span', '', stamp(item.createdAt)),
        el('span', '', item.actorId ? '변경자 ' + item.actorId : '자동 동기화')));
  }

  function updateResults() {
    const pending = !showAudit && drafts.size ? ' · 저장 전 ' + drafts.size : '';
    $('results').textContent = (showAudit ? log.querySelectorAll('.audit-row') : list.querySelectorAll('.service-row')).length
      + '건' + pending;
  }

  function render() {
    const query = search.value;
    setBusy($('sync'), busy);
    $('servicesTab').disabled = busy;
    $('auditTab').disabled = busy;
    pressed($('servicesTab'), !showAudit);
    pressed($('auditTab'), showAudit);
    list.hidden = showAudit;
    log.hidden = !showAudit;
    filter.hidden = showAudit;
    $('sync').hidden = showAudit;
    $('synced').hidden = showAudit;
    search.placeholder = showAudit ? '서비스 키, 변경자 검색' : '서비스 이름, 키, 분류 검색';
    search.setAttribute('aria-label', search.placeholder);
    $('results').textContent = '';
    if (showAudit) {
      if (!audit) return log.replaceChildren(busy ? loading() : '');
      const items = audit.filter(item => matches(query, item.serviceKey, item.actorId || '자동 동기화'));
      log.replaceChildren(...items.map(auditRow));
      if (!items.length) log.append(empty('History', query ? '검색 결과가 없습니다' : '변경 기록이 없습니다'));
    } else {
      if (!snapshot) return list.replaceChildren(busy ? loading() : '');
      const synced = snapshot.syncedAt ? stamp(snapshot.syncedAt) : '기록 없음';
      $('synced').textContent = '최근 동기화  ' + synced;
      if (snapshot.stale) $('synced').append(el('strong', 'warning', '최신 목록을 가져오지 못했습니다.'));
      const services = snapshot.services.filter(row => {
        if (!matches(query, row.name, row.serviceKey, row.category)) return false;
        return ({
          all: true, on: row.enabled, off: !row.enabled, locked: !editable(row), edited: drafts.has(row.id),
        })[filter.value];
      });
      const head = el('div', 'service-head', el('span', '', '서비스 정보'),
        ...Object.values(features).map(label => el('span', '', label)), el('span', '', '변경 사항'));
      head.setAttribute('aria-hidden', 'true');
      list.replaceChildren(head, ...services.map(serviceRow));
      if (!services.length) list.append(empty('Settings2', snapshot.services.length ? '조건에 맞는 서비스가 없습니다' : '등록된 서비스가 없습니다'));
    }
    updateResults();
  }

  function applySnapshot(value) {
    snapshot = value;
    let conflict = false;
    for (const [id, draft] of drafts) {
      const row = snapshot.services.find(item => item.id === id);
      if (!row || !editable(row) || row.revision !== draft.revision) {
        drafts.delete(id);
        conflict = true;
      }
    }
    if (conflict) feedback(error, '다른 곳에서 수정된 서비스는 최신 설정으로 바뀌었습니다.');
  }

  async function load(action = 'load', service) {
    if (busy) return;
    busy = true;
    saving = service?.id;
    const isAudit = showAudit;
    feedback(error);
    render();
    try {
      if (isAudit) {
        audit = (await request('/admin/audit?limit=50')).items;
      } else if (action === 'save') {
        const draft = drafts.get(service.id);
        const value = await request('/admin/services/' + encodeURIComponent(service.id), 'PATCH',
          servicePatch(service, draft));
        drafts.delete(service.id);
        applySnapshot(value);
        notice(service.name + ' 설정을 저장했습니다.');
      } else if (action === 'sync') {
        applySnapshot(await request('/admin/services/sync', 'POST', {}));
        if (!snapshot.stale) notice('서비스 목록을 동기화했습니다.');
      } else {
        applySnapshot(await request('/admin/services'));
      }
    } catch (cause) {
      if (cause.status === 409 && service) {
        drafts.delete(service.id);
        try {
          applySnapshot(await request('/admin/services'));
          feedback(error, service.name + ' 설정이 변경되어 최신 내용을 불러왔습니다.');
        } catch {
          snapshot = undefined;
          feedback(error, '설정 충돌 후 최신 목록을 가져오지 못했습니다.', () => load());
        }
      } else {
        feedback(error, (service ? service.name + ' 저장 실패. ' : '') + errorText(cause), () => load(action, service));
      }
      if (!$('admin').hidden) error.scrollIntoView({ block: 'nearest' });
    } finally {
      busy = false;
      saving = undefined;
      render();
    }
  }

  function open(auditing = false) {
    if (busy) return;
    showAudit = auditing;
    search.value = '';
    filter.value = 'all';
    load();
  }
  search.addEventListener('input', render);
  filter.addEventListener('change', render);
  $('servicesTab').onclick = () => open();
  $('auditTab').onclick = () => open(true);
  $('sync').onclick = () => load('sync');
  return open;
}
