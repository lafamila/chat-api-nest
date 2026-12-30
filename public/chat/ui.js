export const $ = id => document.getElementById(id);

export function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter(child => child != null));
  return node;
}

export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '/chat/icons.svg#' + name);
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

export function button(text, symbol, action, style = 'action secondary', label = text) {
  const node = el('button', style, symbol && icon(symbol), text);
  node.type = 'button';
  if (label && label !== text) node.setAttribute('aria-label', label);
  if (!text) node.title = label;
  node.addEventListener('click', action);
  return node;
}

export function setBusy(node, busy) {
  node.disabled = busy;
  node.setAttribute('aria-busy', String(busy));
}

export function loading() {
  return el('div', 'center loading', icon('LoaderCircle'), '불러오는 중…');
}

export function empty(symbol, title, action) {
  return el('div', 'empty center', icon(symbol), el('strong', '', title), action);
}

export function feedback(target, text, retry) {
  target.hidden = !text;
  target.replaceChildren();
  if (!text) return;
  target.className = 'feedback';
  target.append(icon('CircleAlert'), el('span', '', text));
  if (retry) target.append(button('다시 시도', 'RefreshCw', retry, 'action quiet'));
}

let noticeTimer;
export function notice(text) {
  const target = $('notice');
  clearTimeout(noticeTimer);
  target.textContent = text;
  target.hidden = false;
  noticeTimer = setTimeout(() => { target.hidden = true; }, 3300);
}

export function dialog(title, ...content) {
  const modal = $('modal');
  const error = el('div');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const heading = el('h2', '', title);
  heading.id = 'modalTitle';
  const close = button('', 'X', () => modal.close(), 'tool', '닫기');
  modal.replaceChildren(el('header', 'section-head', heading, close), ...content, error);
  if (!modal.open) modal.showModal();
  close.focus({ preventScroll: true });
  return error;
}

export const presenceLabels = {
  online: '온라인', away: '자리 비움', invisible: '오프라인으로 표시', offline: '오프라인',
};

export function avatar(account, status) {
  const hash = Array.from(account.id).reduce((n, char) => (n * 31 + char.codePointAt(0)) >>> 0, 0);
  const name = account.name.trim();
  const text = /^[가-힣]{3}$/.test(name) ? name.slice(1) : Array.from(name)[0]?.toUpperCase();
  const node = el('span', 'avatar tone-' + hash % 8, text);
  node.setAttribute('aria-hidden', 'true');
  if (status && presenceLabels[status]) {
    const dot = el('span', 'dot ' + status);
    dot.title = presenceLabels[status];
    node.append(dot);
  }
  return node;
}

export function identity(account, status) {
  const detail = [status && presenceLabels[status], account.loginId && '@' + account.loginId]
    .filter(Boolean).join(' · ');
  return el('span', 'identity', avatar(account, status),
    el('span', 'person', el('strong', 'truncate', account.name), detail && el('span', 'truncate', detail)));
}

export function count(target, value) {
  target.textContent = value > 99 ? '99+' : String(value);
  target.hidden = !value;
}

export function pressed(node, selected) {
  node.setAttribute('aria-pressed', String(selected));
}

const format = options => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', ...options });
const day = format({ dateStyle: 'full' });
const dateTime = format({ dateStyle: 'medium', timeStyle: 'short' });
const time = format({ hour: 'numeric', minute: '2-digit' });
const short = format({ month: 'short', day: 'numeric' });
export const dayLabel = value => day.format(new Date(value));
export const stamp = value => dateTime.format(new Date(value));
export const clock = value => time.format(new Date(value));

export function recent(value) {
  const now = Date.now();
  if (dayLabel(value) === dayLabel(now)) return clock(value);
  if (dayLabel(value) === dayLabel(now - 86400000)) return '어제';
  return short.format(new Date(value));
}
