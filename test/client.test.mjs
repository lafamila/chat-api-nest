import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatClient, parseEventStream } from '../examples/chat-client.mjs';

const session = (token = 'chat-only') => ({ token, expiresAt: new Date(Date.now() + 60_000).toISOString() });

test('client keeps nullable public account IDs without display alias substitution', async () => {
  const account = { id: 'social', loginId: null, name: 'Social Person' };
  const client = new ChatClient({
    baseUrl: 'https://chat.example/api', getSession: async () => ({ ...session(), account }),
    fetchImpl: async () => Response.json({ friends: [account] }),
  });
  assert.deepEqual((await client.credentials()).account, account);
  assert.deepEqual(await client.request('/friends'), { friends: [account] });
});

test('concurrent API calls share exchange and keep chat credentials out of URLs', async () => {
  let exchanges = 0;
  const client = new ChatClient({ baseUrl: 'https://chat.example/api', getSession: async () => { exchanges++; return session(); }, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://chat.example/api/friends');
    assert.equal(options.headers.Authorization, 'Bearer chat-only');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    return Response.json({ friends: [] });
  } });
  await Promise.all([client.request('/friends'), client.request('/friends')]);
  assert.equal(exchanges, 1);
  assert.throws(() => client.url('//evil.example'), /relative/);
  assert.throws(() => client.url('/\\evil.example'), /relative/);
});

test('401 renews once but never retries an ambiguous failed message send', async () => {
  let exchanges = 0, requests = 0;
  const client = new ChatClient({ baseUrl: 'https://chat.example/api', getSession: async () => session(`session-${++exchanges}`), fetchImpl: async () => {
    requests++;
    return Response.json({ message: 'Expired' }, { status: 401 });
  } });
  await assert.rejects(client.request('/friends'), { status: 401 });
  assert.equal(requests, 2);
  assert.equal(exchanges, 2);
  client.fetch = async () => { requests++; throw new Error('Connection lost'); };
  await assert.rejects(client.request('/messages', { method: 'POST', body: { text: 'hello' } }), /Connection lost/);
  assert.equal(requests, 3);
});

test('SSE survives split UTF-8/CRLF, comments and multiline JSON without losing messages', async () => {
  const bytes = new TextEncoder().encode(': heartbeat\r\nevent: message.created\r\nid: 42\r\ndata: {"text":\r\ndata: "안녕"}\r\n\r\nevent: presence.updated\ndata: {"status":"away"}\n\n');
  const stream = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const events = [];
  for await (const event of parseEventStream(stream)) events.push(event);
  assert.deepEqual(events, [
    { type: 'message.created', id: '42', data: { text: '안녕' } },
    { type: 'presence.updated', id: undefined, data: { status: 'away' } },
  ]);
});

test('oversized unterminated SSE frames fail with a bounded buffer', async () => {
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('a'.repeat(65_537))); controller.close(); } });
  await assert.rejects(async () => { for await (const _ of parseEventStream(stream)) {} }, /too large/);
});

test('one-shot event stream reconciles durable state on connection and closes after EOF', async () => {
  let reconciled = 0;
  const client = new ChatClient({ baseUrl: 'https://chat.example/api', getSession: async () => session(), fetchImpl: async (url, options) => {
    assert.equal(url, 'https://chat.example/api/events');
    assert.equal(options.headers.Authorization, 'Bearer chat-only');
    return new Response('event: ready\ndata: {"ok":true}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const events = [];
  for await (const event of client.events({ reconnect: false, onConnect: async () => { reconciled++; } })) events.push(event);
  assert.equal(reconciled, 1);
  assert.equal(events[0].type, 'ready');
});
