import { parseEventStream } from './events.mjs';

// The HttpOnly cookie authenticates the browser; the in-memory value binds requests to this page.
export function createApi(expired, fetchImpl = fetch) {
  let csrf;
  let accountId;
  let closed = false;

  async function request(path, method = 'GET', body, streamSignal) {
    if (closed || !path.startsWith('/') || path.startsWith('//') || /[\\#]/.test(path)) {
      throw new Error('Invalid request');
    }
    if (!csrf && (path !== '/web/me' || method !== 'GET')) throw new Error('Missing session');
    const headers = { Accept: streamSignal ? 'text/event-stream' : 'application/json' };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetchImpl('/api' + path, {
      method, headers, credentials: 'same-origin', mode: 'same-origin', cache: 'no-store',
      redirect: 'error', signal: streamSignal || AbortSignal.timeout(20000),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      if (response.status === 401 && !closed) {
        closed = true;
        expired();
      }
      throw Object.assign(new Error('Chat request failed'), { status: response.status });
    }
    if (closed) throw new Error('Closed session');
    if (streamSignal) {
      if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
        throw new Error('Missing stream');
      }
      return response.body;
    }
    if (response.status === 204) return;
    return response.json();
  }

  async function me() {
    const { csrfToken, ...session } = await request('/web/me');
    if (!session.account?.id || !csrfToken || !Number.isFinite(Date.parse(session.expiresAt))) {
      throw new Error('Invalid session');
    }
    if (accountId && (accountId !== session.account.id || csrf !== csrfToken)) {
      closed = true;
      expired();
      throw new Error('Account changed');
    }
    accountId = session.account.id;
    csrf = csrfToken;
    return session;
  }

  return { me, request, events: signal => request('/events', 'GET', undefined, signal) };
}

export function errorText(error) {
  return ({
    400: '입력한 내용을 확인해 주세요.',
    401: '로그인이 만료됐습니다.',
    403: '접근 권한이 없습니다.',
    404: '대상을 찾을 수 없습니다.',
    409: '이미 변경된 항목입니다.',
    429: '요청이 많습니다. 잠시 후 다시 시도해 주세요.',
  })[error.status] || '서버에 연결하지 못했습니다.';
}

export const eventTypes = [
  'ready', 'heartbeat', 'message.created', 'conversation.read', 'presence.changed',
  'friend-request.created', 'friend-request.accepted', 'friend-request.rejected',
  'friend-request.cancelled', 'friend.removed', 'relationship.blocked', 'extension.event',
];

// Fetch keeps the binding in a header, never in the stream URL.
export function listen(events, onEvent, onDisconnect, sameAccount) {
  let stream, timer, watchdog;
  let stopped = false;
  let delay = 1000;
  let timeout = 60000;

  function close() {
    stream?.abort();
    stream = undefined;
    clearTimeout(timer);
    clearTimeout(watchdog);
  }

  function reconnect() {
    close();
    if (stopped) return;
    onDisconnect();
    // A login callback revokes the old stream before its replacement cookie reaches the browser.
    // Wait for the retry, then confirm the account before accepting any more events.
    timer = setTimeout(async () => {
      if (stopped) return;
      if (sameAccount && !await sameAccount()) return reconnect();
      if (!stopped) connect();
    }, delay);
    delay = Math.min(delay * 2, 30000);
  }

  async function connect() {
    const source = new AbortController();
    stream = source;
    watchdog = setTimeout(reconnect, timeout);
    try {
      for await (const { type, data: payload } of parseEventStream(await events(source.signal))) {
        if (source !== stream) return;
        if (!eventTypes.includes(type) || payload?.type !== type || !payload.data) continue;
        if (type === 'ready') {
          delay = 1000;
          timeout = Math.max(30000, (payload.data.heartbeatIntervalSeconds || 25) * 3000);
        }
        clearTimeout(watchdog);
        watchdog = setTimeout(reconnect, timeout);
        onEvent(type, payload.data);
      }
    } catch { /* EOF and transport errors use the same bounded reconnect. */ }
    if (source === stream) reconnect();
  }

  connect();
  return () => { stopped = true; close(); };
}
