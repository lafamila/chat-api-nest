import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createApi, eventTypes, listen } from '../public/chat/api.js';
import {
  canToggle, editable, flags, historyPage, matches, mergeMessages, outgoing, peerOf,
  reconcileConversations, servicePatch, visibleIncoming,
} from '../public/chat/model.js';
import { dayLabel } from '../public/chat/ui.js';

const read = file => readFileSync(new URL('../public/chat/' + file, import.meta.url), 'utf8');
const html = read('index.html');
const scripts = ['api', 'app', 'ui', 'messages', 'model', 'social', 'admin'].map(file => read(file + '.js')).join('\n');
const account = { id: 'self', name: '테스트', loginId: null };
const session = { account, isSuperAdmin: false, csrfToken: 'fixture-csrf', expiresAt: '2030-01-01T00:00:00Z' };

test('authenticated shell uses local CSP-compatible assets, text nodes, unique ids and labeled inputs', () => {
  assert.match(html, /<html lang="ko">/);
  assert.match(html, /<script type="module" src="\/chat\/app.js"><\/script>/);
  assert.doesNotMatch(html, /<style|\sstyle=|\son\w+=|javascript:|<script(?![^>]* src=)/i);
  for (const [, path] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    assert.match(path, /^\/chat\/[a-z0-9.-]+$/);
    assert.ok(read(path.slice(6)));
  }
  const css = read('chat.css') + read('admin.css');
  assert.doesNotMatch(css, /@import|url\(|gradient\(/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /max-width: 760px/);
  assert.doesNotMatch(scripts, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\.style\.|\beval\(|localStorage|sessionStorage|indexedDB|document\.cookie|Authorization|Bearer/);
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(ids.length, new Set(ids).size);
  for (const [, id] of scripts.matchAll(/\$\('([\w-]+)'\)/g)) assert.ok(ids.includes(id), id);
  for (const [control] of html.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)) assert.match(control, /aria-label=/);
  const sprite = read('icons.svg');
  assert.match(sprite, /Lucide Contributors/);
  assert.match(sprite, /The MIT License/);
  for (const [, name] of html.matchAll(/data-icon="(\w+)"/g)) assert.ok(sprite.includes('id="' + name + '"'));
});

test('the HttpOnly session is bound to every read, stream and write after bootstrap', async () => {
  const calls = [];
  const api = createApi(assert.fail, async (path, init) => {
    calls.push({ path, ...init });
    if (path === '/api/web/me') return Response.json(session);
    if (path === '/api/events') return new Response('', { headers: { 'Content-Type': 'text/event-stream' } });
    return init.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ ok: true });
  });
  await assert.rejects(api.request('/messages', 'POST', {}));
  const me = await api.me();
  assert.equal(me.account.loginId, null);
  assert.equal('csrfToken' in me, false);
  await api.request('/friends');
  await api.request('/presence/preference', 'PATCH', { status: 'invisible' });
  assert.equal(await api.request('/blocks/one', 'DELETE'), undefined);
  assert.deepEqual(await api.request('/web/logout', 'POST', {}), { ok: true });
  const signal = new AbortController().signal;
  await api.events(signal);
  for (const call of calls) {
    assert.equal(call.credentials, 'same-origin');
    assert.equal(call.mode, 'same-origin');
    assert.equal(call.redirect, 'error');
    assert.equal(call.cache, 'no-store');
    assert.equal(call.headers['X-CSRF-Token'], call.path === '/api/web/me' ? undefined : session.csrfToken);
    assert.equal(call.path.includes(session.csrfToken), false);
  }
  assert.equal(calls.at(-1).path, '/api/events');
  assert.equal(calls.at(-1).signal, signal);
  assert.equal(calls.at(-2).body, '{}');
  assert.equal(calls[3].body, undefined);
  assert.equal(calls[2].headers['Content-Type'], 'application/json');
  await assert.rejects(api.request('//example.invalid/'));
  assert.equal(calls.length, 6);
});

test('expired sessions and account changes close the client, without retrying the write', async () => {
  for (const next of [new Response(null, { status: 401 }), Response.json({ ...session, csrfToken: 'changed' }), Response.json({
    ...session, account: { ...account, id: 'different' },
  })]) {
    let expired = 0;
    let calls = 0;
    const api = createApi(() => expired++, async () => calls++ ? next : Response.json(session));
    await api.me();
    await assert.rejects(api.me());
    await assert.rejects(api.request('/messages', 'POST', {}));
    assert.equal(expired, 1);
    assert.equal(calls, 2);
  }
});

test('bound fetch SSE parses envelopes, ignores malformed events, reconnects and aborts on disposal', async t => {
  const streams = [];
  const received = [];
  let failures = 0;
  const settle = () => new Promise(resolve => setImmediate(resolve));
  function events(signal) {
    return new ReadableStream({
      start(controller) {
        streams.push({
          signal, done: () => controller.close(),
          emit(type, payload) {
            controller.enqueue(new TextEncoder().encode('event: ' + type + '\ndata: ' + JSON.stringify(payload) + '\n\n'));
          },
        });
        signal.addEventListener('abort', () => controller.error(new Error('closed')));
      },
    });
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stop = listen(events, (type, data) => received.push([type, data]), () => failures++);
  const [first] = streams;
  first.emit('ready', { type: 'message.created', data: {} });
  for (const type of eventTypes) first.emit(type, { type, data: { id: 1 } });
  await settle();
  assert.deepEqual(received, eventTypes.map(type => [type, { id: 1 }]));
  assert.ok(eventTypes.includes('friend-request.cancelled'));
  first.done();
  await settle();
  assert.equal(first.signal.aborted, true);
  assert.equal(failures, 1);
  t.mock.timers.tick(1000);
  streams[1].emit('ready', { type: 'ready', data: { heartbeatIntervalSeconds: 10 } });
  await settle();
  assert.equal(received.length, eventTypes.length + 1);
  t.mock.timers.tick(31000);
  assert.equal(failures, 2);
  stop();
  t.mock.timers.tick(60000);
  assert.equal(streams.length, 2);
  assert.ok(streams[1].signal.aborted);
});

test('reconnection waits for the replacement cookie and will not open a different account’s stream', async t => {
  let checked = 0;
  let opened = 0;
  const events = async () => { opened++; throw Error('closed'); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stop = listen(events, () => {}, () => {}, async () => { checked++; return false; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checked, 0);
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(checked, 1);
  assert.equal(opened, 1);
  stop();
  t.mock.timers.tick(60000);
  assert.equal(checked, 1);
});

test('backfill follows newest-first cursors until the previous durable anchor, not a new live message', async () => {
  const paths = [];
  const request = async path => {
    paths.push(path);
    return paths.length === 1
      ? { messages: [{ id: 'live' }, { id: 'gap2' }], nextCursor: 'next+/' }
      : { messages: [{ id: 'gap1' }, { id: 'old' }], nextCursor: 'more' };
  };
  const result = await historyPage(request, 'peer/a', { anchor: 'old' });
  assert.deepEqual(paths, ['/messages/peer%2Fa?limit=30', '/messages/peer%2Fa?limit=30&cursor=next%2B%2F']);
  assert.deepEqual(result.messages.map(row => row.id), ['live', 'gap2', 'gap1', 'old']);
  await historyPage(request, 'peer', { cursor: 'older' });
  assert.equal(paths[2], '/messages/peer?limit=30&cursor=older');
  await assert.rejects(historyPage(async () => ({ messages: [], nextCursor: 'loop' }), 'peer', { anchor: 'missing' }));
});

test('a failed send reuses its exact body and id; only the correct sender acknowledges pending', async () => {
  const payload = outgoing('peer', '  한 줄\n두 줄 ');
  assert.equal(payload.body, '한 줄\n두 줄');
  assert.notEqual(outgoing('peer', payload.body).clientMessageId, payload.clientMessageId);
  assert.equal(outgoing('peer', '  '), undefined);
  assert.equal(outgoing('peer', 'a'.repeat(4001)), undefined);
  const sent = { ...payload, id: 's', sequence: '9007199254740993', senderAccountId: 'self' };
  const posted = [];
  const api = createApi(assert.fail, async (path, init) => {
    if (path === '/api/web/me') return Response.json(session);
    assert.equal(path, '/api/messages');
    posted.push(init.body);
    if (posted.length === 1) throw new TypeError('lost response');
    return Response.json({ ...sent, idempotentReplay: true });
  });
  await api.me();
  await assert.rejects(api.request('/messages', 'POST', payload));
  assert.equal(posted.length, 1);
  const replay = await api.request('/messages', 'POST', payload);
  assert.equal(posted[0], posted[1]);
  const sameKey = { ...sent, id: 'r', sequence: '9007199254740992', recipientAccountId: 'self', senderAccountId: 'peer' };
  const unrelated = { ...sent, recipientAccountId: 'third', senderAccountId: 'other' };
  assert.equal(peerOf(unrelated, 'self'), null);
  const thread = { peer: { id: 'peer' }, messages: new Map(), pending: new Map([[payload.clientMessageId, payload]]) };
  mergeMessages(thread, [sameKey, unrelated], 'self');
  assert.equal(thread.pending.size, 1);
  const timeline = mergeMessages(thread, [sent, replay, sameKey], 'self');
  assert.deepEqual(timeline.map(message => message.id), ['r', 's']);
  assert.equal(thread.pending.size, 0);
});

test('read marker selects the newest visible incoming tail, never a message below the viewport', () => {
  const thread = { messages: new Map(), marked: 0n };
  const rows = [50, 110, 220, 360, 480].map((bottom, index) => {
    const id = String(index + 1);
    thread.messages.set(id, { id, sequence: id });
    return { dataset: { incoming: id }, getBoundingClientRect: () => ({ top: bottom - 90, bottom }) };
  });
  const viewport = {
    querySelectorAll: () => rows,
    getBoundingClientRect: () => ({ top: 100, bottom: 330 }),
  };
  assert.equal(visibleIncoming(viewport, thread).id, '3');
  thread.marked = 3n;
  assert.equal(visibleIncoming(viewport, thread), undefined);
  viewport.getBoundingClientRect = () => ({ top: 200, bottom: 480 });
  assert.equal(visibleIncoming(viewport, thread).id, '5');
});

test('late snapshots keep newer live previews without resurrecting a removed peer', () => {
  const peer = { id: 'kept' };
  const live = { peer, latestMessage: { sequence: '10', createdAt: '2026-01-02' }, unreadCount: 2 };
  const removed = { ...live, peer: { id: 'removed' } };
  const older = { peer, latestMessage: { sequence: '9', createdAt: '2026-01-01' }, unreadCount: 1 };
  const quiet = { peer: { id: 'quiet' }, latestMessage: null, unreadCount: 0 };
  assert.deepEqual(reconcileConversations([quiet, older], [removed, live]), [live, quiet]);
  const read = { ...live, unreadCount: 0 };
  assert.deepEqual(reconcileConversations([read], [live]), [read]);
});

test('service saves are revision-bound, restrictive by default and enforce all dependencies', () => {
  const service = { id: '1', serviceKey: 'fixture', status: 'active', revision: 7, builtin: false };
  const on = { enabled: true, friends: true, messages: true, presence: true, extensions: true };
  const off = { enabled: false, friends: false, messages: false, presence: false, extensions: false };
  assert.deepEqual(flags({}), off);
  assert.deepEqual(flags({ ...on, enabled: false }), off);
  assert.deepEqual(flags({ ...on, friends: false }), { ...off, enabled: true });
  assert.deepEqual(flags({ ...on, presence: false }), { ...on, presence: false, extensions: false });
  assert.deepEqual(flags({ ...on, messages: false }), { ...on, messages: false });
  assert.deepEqual(servicePatch(service, { ...on, revision: 43, id: 'other' }), { ...on, revision: 7 });
  assert.ok(canToggle(service, off, 'enabled'));
  assert.ok(!canToggle(service, off, 'friends'));
  assert.ok(!canToggle(service, { ...off, enabled: true }, 'messages'));
  assert.ok(!canToggle(service, { ...on, presence: false }, 'extensions'));
  for (const limits of [{ serviceKey: 'chat' }, { builtin: true }, { status: 'disabled' },
    { status: 'archived' }, { status: 'unrecognized' }]) {
    const row = { ...service, ...limits };
    assert.ok(!editable(row));
    assert.ok(!canToggle(row, on, 'enabled'));
    assert.throws(() => servicePatch(row, on));
  }
});

test('null local IDs remain searchable by name and dates use the Seoul calendar', () => {
  assert.ok(matches(' 테스트 ', account.name, account.loginId));
  assert.ok(matches('ABC', 'abc'));
  assert.ok(!matches('null', account.name, account.loginId));
  assert.equal(dayLabel('2026-12-31T15:00:00Z'), dayLabel('2027-01-01T08:59:59+09:00'));
  assert.notEqual(dayLabel('2026-12-31T14:59:59Z'), dayLabel('2026-12-31T15:00:00Z'));
});
