/** Fetch-based adapter for browsers and Node 22+. Auth tokens stay in the BFF. */
export class ChatClient {
  constructor({ baseUrl, getSession, fetchImpl = globalThis.fetch }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.getSession = getSession;
    this.fetch = fetchImpl;
    this.session = null;
    this.sessionRequest = null;
  }

  async credentials(force = false) {
    if (this.sessionRequest) return this.sessionRequest;
    if (!force && this.session && Date.parse(this.session.expiresAt) > Date.now() + 5_000) {
      return this.session;
    }
    this.sessionRequest = Promise.resolve().then(() => this.getSession()).then((session) => {
      if (!session?.token || !Number.isFinite(Date.parse(session.expiresAt)) || Date.parse(session.expiresAt) <= Date.now()) {
        throw new Error('Invalid chat session');
      }
      this.session = session;
      return session;
    }).finally(() => { this.sessionRequest = null; });
    return this.sessionRequest;
  }

  async request(path, { method = 'GET', body, signal } = {}) {
    let session = await this.credentials();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await this.fetch(this.url(path), {
        method, signal, redirect: 'error', credentials: 'omit',
        headers: {
          Authorization: `Bearer ${session.token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        session = await this.credentials(true);
        continue;
      }
      if (!response.ok) throw await responseError(response);
      return response.status === 204 ? undefined : response.json();
    }
  }

  /** onConnect should reload friends/requests/history, including after reconnect. */
  async *events({ signal, onConnect, path = '/events', reconnect = true } = {}) {
    let delay = 500;
    while (!signal?.aborted) {
      const session = await this.credentials();
      const expiry = new AbortController();
      const streamSignal = signal ? AbortSignal.any([signal, expiry.signal]) : expiry.signal;
      const timer = setTimeout(() => expiry.abort(), Math.max(1, Date.parse(session.expiresAt) - Date.now()));
      let response;
      try {
        response = await this.fetch(this.url(path), {
          signal: streamSignal, redirect: 'error', credentials: 'omit',
          headers: { Authorization: `Bearer ${session.token}`, Accept: 'text/event-stream' },
        });
        if (!response.ok) throw await responseError(response);
        if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
          throw new ChatError('Expected an event stream', 400);
        }
        await onConnect?.();
        for await (const event of parseEventStream(response.body)) {
          delay = 500;
          yield event;
        }
      } catch (error) {
        if (signal?.aborted) return;
        if (error.status === 401) this.session = null;
        else if (error.status && error.status < 500 && error.status !== 429) throw error;
        else if (!reconnect && !expiry.signal.aborted) throw error;
      } finally {
        clearTimeout(timer);
        expiry.abort();
        await response?.body?.cancel().catch(() => {});
      }
      if (!reconnect || signal?.aborted) return;
      await pause(delay, signal);
      delay = Math.min(delay * 2, 10_000);
    }
  }

  url(path) {
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.includes('#')) {
      throw new Error('Use an API-relative path');
    }
    return `${this.baseUrl}${path}`;
  }
}

export class ChatError extends Error {
  constructor(message, status) { super(message); this.name = 'ChatError'; this.status = status; }
}

async function responseError(response) {
  const body = await response.json().catch(() => ({}));
  return new ChatError(typeof body.message === 'string' ? body.message : `Chat request failed (${response.status})`, response.status);
}

export async function* parseEventStream(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let type = 'message';
  let id;
  let data = [];
  let eventBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        eventBytes += line.length;
        if (eventBytes > 65_536) throw new ChatError('Event is too large', 400);
        if (!line) {
          if (data.length) yield { type, id, data: JSON.parse(data.join('\n')) };
          type = 'message'; id = undefined; data = []; eventBytes = 0;
          continue;
        }
        if (line.startsWith(':')) continue;
        const separator = line.indexOf(':');
        const field = separator < 0 ? line : line.slice(0, separator);
        const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
        if (field === 'event') type = value;
        if (field === 'id' && !value.includes('\0')) id = value;
        if (field === 'data') data.push(value);
      }
      if (buffer.length + eventBytes > 65_536) throw new ChatError('Event is too large', 400);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function pause(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}
