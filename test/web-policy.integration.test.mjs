import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { NestFactory } from '@nestjs/core';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';
import { createClient } from 'redis';
import { AppModule } from '../dist/app.module.js';
import { SERVICE_CLAIM } from '../dist/auth/auth.types.js';
import { DatabaseService } from '../dist/database/database.service.js';
import { ServiceControlService } from '../dist/policy/service-control.service.js';
import { ADMIN_CLAIM, OTP_CLAIM } from '../dist/web/web-config.js';
import { WebSessionService } from '../dist/web/web-session.service.js';
import { webPaths } from '../dist/web/web.controller.js';

const options = { skip: process.env.CHAT_INTEGRATION_TESTS !== '1', timeout: 60_000 };
const on = { enabled: true, friends: true, messages: true, presence: true, extensions: true };
const off = { enabled: false, friends: false, messages: false, presence: false, extensions: false };
const flags = row => Object.fromEntries(Object.keys(on).map(key => [key, row[key]]));
const origin = 'https://chat.example.test';

// The existing integration suite truncates its default schema and clears its Redis prefix.
// Never share either namespace, even when all files run against the same test infrastructure.
async function isolated(run) {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL is required');
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.match(decodeURIComponent(url.pathname), /test/i, 'Use a dedicated test database');
  const schema = 'chat_policy_' + randomUUID().replaceAll('-', '');
  const control = new Client({ connectionString: url.href });
  const original = new Map();
  function configure(values) {
    for (const [key, value] of Object.entries(values)) {
      if (!original.has(key)) original.set(key, process.env[key]);
      process.env[key] = value;
    }
  }
  await control.connect();
  try {
    await control.query('CREATE SCHEMA ' + schema);
    url.searchParams.set('options', '-c search_path=' + schema + ',public');
    configure({ DATABASE_URL: url.href });
    try {
      await run(configure);
    } finally {
      await control.query('DROP SCHEMA ' + schema + ' CASCADE');
    }
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await control.end();
  }
}

for (const [legacy, expected] of [['', []], ['game, todo,game,chat', ['game', 'todo']]]) {
  test('migration imports the legacy list once: ' + (legacy || 'empty'), options, () => isolated(async configure => {
    for (const [iteration, keys] of [legacy, 'extra,game,todo'].entries()) {
      configure({ AUTH_ALLOWED_SERVICE_KEYS: keys });
      const db = new DatabaseService();
      try {
        await db.ready();
        const { rows } = await db.query('SELECT * FROM chat_service_policies ORDER BY service_key');
        assert.deepEqual(rows.map(row => row.service_key), expected);
        for (const row of rows) {
          assert.equal(row.auth_id, null);
          assert.deepEqual(flags(row), iteration && row.service_key === 'game' ? { ...on, messages: false } : on);
        }
        if (!iteration) await db.query("UPDATE chat_service_policies SET messages=false WHERE service_key='game'");
      } finally {
        await db.onModuleDestroy();
      }
    }
  }));
}

function registration(serviceKey, status = 'active') {
  return {
    id: randomUUID(), serviceKey, name: serviceKey + ' service', category: 'communication',
    status, updatedAt: new Date().toISOString(),
  };
}

async function mockAuth() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), alg: 'RS256', kid: 'policy-test', use: 'sig' };
  const catalog = {
    services: [registration('chat'), registration('game'), registration('todo'), registration('new')],
    calls: 0, unavailable: false,
  };
  const actor = { id: 'operator', access: randomUUID(), otpAt: Math.floor(Date.now() / 1000) };
  const server = http.createServer((req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return reply(405, {});
    if (req.url === '/oauth/jwks') return reply(200, { keys: [jwk] });
    if (req.url === '/oidc/userinfo' && req.headers.authorization === 'Bearer ' + actor.access) {
      return reply(200, { sub: actor.id, [ADMIN_CLAIM]: true, [OTP_CLAIM]: actor.otpAt });
    }
    if (req.url !== '/api/internal/services') return reply(404, {});
    if (req.headers['x-auth-service-key-id'] !== 'catalog-test' ||
        req.headers['x-auth-service-secret'] !== secret || req.headers.authorization) return reply(403, {});
    catalog.calls++;
    return catalog.unavailable ? reply(503, {}) : reply(200, { services: catalog.services });
  });
  const secret = randomUUID();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const issuer = 'http://127.0.0.1:' + server.address().port;
  function token(account, key) {
    return new SignJWT({
      name: account, preferred_username: account,
      [SERVICE_CLAIM]: { key, permission: 'visitor', permissionSchemaVersion: 1 },
    }).setSubject(account).setAudience('service:' + key).setIssuer(issuer).setIssuedAt()
      .setExpirationTime('5m').setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).sign(privateKey);
  }
  return { issuer, actor, token, catalog, secret, server };
}

async function openEvents(base, token, streams) {
  const abort = new AbortController();
  const response = await fetch(base + '/events', {
    headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' },
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(50_000)]),
  });
  assert.equal(response.status, 200);
  const events = [];
  let closed = false;
  let failure;
  const done = (async () => {
    let text = '';
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        text = (text + chunk).replaceAll('\r\n', '\n');
        let boundary;
        while ((boundary = text.indexOf('\n\n')) !== -1) {
          const data = text.slice(0, boundary).split('\n').filter(line => line.startsWith('data:'))
            .map(line => line.slice(5)).join('\n');
          text = text.slice(boundary + 2);
          if (data.trim()) events.push(JSON.parse(data));
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) failure = error;
    } finally {
      closed = true;
    }
  })();
  async function wait(type, predicate = () => true) {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      if (failure) throw failure;
      if (type === 'closed' && closed) return;
      const event = events.find(item => item.type === type && predicate(item.data));
      if (event) return event.data;
      if (closed) break;
      await delay(15);
    }
    assert.fail('SSE expected ' + type + ', got ' + events.map(item => item.type).join(','));
  }
  const stream = { events, wait, stop: () => { abort.abort(); return done; } };
  streams.push(stream);
  return { ...stream, ready: await wait('ready') };
}

async function application(configure, run) {
  const prefix = 'chat:policy:' + randomUUID();
  const redisUrl = process.env.TEST_REDIS_URL;
  assert.ok(redisUrl, 'TEST_REDIS_URL is required for the isolated policy integration tests');
  const redis = createClient({ url: redisUrl, socket: { reconnectStrategy: false } });
  const auth = await mockAuth();
  const streams = [];
  let app;
  try {
    configure({
      NODE_ENV: 'test', REDIS_URL: redisUrl, REDIS_PREFIX: prefix,
      AUTH_ISSUER_URL: auth.issuer, AUTH_API_BASE_URL: auth.issuer, AUTH_JWKS_URL: auth.issuer + '/oauth/jwks',
      AUTH_ALLOWED_SERVICE_KEYS: 'game,todo', AUTH_SERVICE_KEY: 'chat',
      AUTH_SERVICE_KEY_ID: 'catalog-test', AUTH_SERVICE_SECRET: auth.secret,
      CHAT_PUBLIC_URL: origin, CHAT_WEB_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      CHAT_OIDC_CLIENT_ID: 'chat-web', CHAT_OIDC_CLIENT_SECRET: randomUUID(),
      CHAT_SERVICE_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
      CHAT_RATE_LIMIT_PER_MINUTE: '1000', CHAT_EXCHANGE_RATE_LIMIT_PER_MINUTE: '1000',
      CHAT_SESSION_TTL_SECONDS: '180', PRESENCE_HEARTBEAT_SECONDS: '1', PRESENCE_TTL_SECONDS: '10',
    });
    await redis.connect();
    app = await NestFactory.create(AppModule, { rawBody: true, logger: false, abortOnError: false });
    app.setGlobalPrefix('api', { exclude: webPaths });
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/api';
    async function request(path, status, { method = 'GET', token, body, headers } = {}) {
      const response = await fetch(base + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: {
          ...(token ? { authorization: 'Bearer ' + token } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers,
        },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      const text = await response.text();
      assert.equal(response.status, status, method + ' ' + path);
      return text ? JSON.parse(text) : undefined;
    }

    // Start after the OIDC callback, but exercise the real encrypted session,
    // cookie, CSRF, OTP and live userinfo checks.
    const { actor } = auth;
    let cookie;
    await app.get(WebSessionService).establish({
      identity: {
        accountId: actor.id, loginId: null, name: 'Operator', permission: 'superadmin',
        serviceKey: 'chat', expiresAt: Date.now() + 300_000,
      },
      admin: true, otpAt: actor.otpAt, access: actor.access, refresh: randomUUID(),
    }, { headers: {} }, { cookie: (key, value) => { cookie = key + '=' + value; } });
    const me = await request('/web/me', 200, { headers: { cookie } });
    assert.equal(me.isSuperAdmin, true);
    const headers = { cookie, origin, 'x-csrf-token': me.csrfToken };
    const admin = (path, status = 200, method = 'GET', body) => request('/admin/' + path, status, { method, body, headers });
    const exchange = async (account, key, status = 201) => request('/session/exchange', status, {
      method: 'POST', token: await auth.token(account, key),
    });
    await run({
      request, admin, exchange, catalog: auth.catalog, db: app.get(DatabaseService), control: app.get(ServiceControlService),
      events: token => openEvents(base, token, streams),
    });
  } finally {
    try {
      await Promise.all(streams.map(stream => stream.stop()));
      if (app) await app.close();
      if (redis.isOpen) {
        for await (const keys of redis.scanIterator({ MATCH: prefix + ':*', COUNT: 100 })) {
          if (keys.length) await redis.del(keys);
        }
      }
    } finally {
      if (redis.isOpen) redis.destroy();
      auth.server.closeAllConnections();
      await new Promise(resolve => auth.server.close(resolve));
    }
  }
}

function service(snapshot, key) {
  const row = snapshot.services.find(item => item.serviceKey === key);
  assert.ok(row, 'missing service: ' + key);
  return row;
}

function edit(admin, row, changes, status = 200) {
  return admin('services/' + row.id, status, 'PATCH', { ...flags(row), ...changes, revision: row.revision });
}

function webhook(request, event, status, overrides = {}) {
  const body = JSON.stringify(event);
  const time = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', process.env.CHAT_SERVICE_WEBHOOK_SECRET).update(time + '.' + body).digest('hex');
  return request('/webhooks/services', status, {
    method: 'POST', body,
    headers: {
      'x-auth-webhook-id': event.id, 'x-auth-webhook-timestamp': time,
      'x-auth-webhook-signature': 'v1=' + signature, ...overrides,
    },
  });
}

test('catalog snapshots, edits, verified webhook retry and service lifecycle', options, () =>
  isolated(configure => application(configure, async ({ admin, exchange, request, catalog, control, db, events }) => {
    assert.equal(catalog.calls, 1);
    const startup = await control.snapshot();
    assert.ok(startup.syncedAt);
    assert.deepEqual(startup.services.map(row => row.serviceKey), ['chat', 'game', 'new', 'todo']);
    assert.deepEqual(flags(service(startup, 'new')), off);
    assert.deepEqual(flags(service(startup, 'game')), on);
    const chat = service(startup, 'chat');
    assert.equal(chat.builtin, true);
    await edit(admin, chat, off, 403);
    await exchange('other', 'chat', 401);
    await exchange('other', 'unknown', 403);
    await exchange('other', 'new', 403);
    assert.equal((await db.query("SELECT 1 FROM chat_accounts WHERE account_id='other'")).rowCount, 0);

    const before = await admin('services');
    const original = service(before, 'game');
    assert.equal(original.revision, service(startup, 'game').revision);
    const changed = await edit(admin, original, { messages: false });
    const game = service(changed, 'game');
    assert.equal(game.revision, original.revision + 1);
    await edit(admin, original, off, 409);
    await edit(admin, game, { unexpected: true }, 400);
    const audit = await admin('audit?limit=10');
    assert.equal(audit.items.length, 1);
    assert.equal(audit.items[0].actorId, 'operator');
    assert.deepEqual(audit.items[0].before, on);
    assert.deepEqual(audit.items[0].after, { ...on, messages: false });

    const { token } = await exchange('member', 'game');
    const stream = await events(token);
    const peer = await exchange('member', 'todo');
    const gameMeta = service(catalog, 'game');
    const event = {
      id: randomUUID(), type: 'service.disabled', occurredAt: new Date().toISOString(), serviceKey: 'chat',
      data: { serviceId: gameMeta.id, serviceKey: 'game', status: 'disabled' },
    };
    const calls = catalog.calls;
    await webhook(request, event, 401, { 'x-auth-webhook-signature': 'v1=' + '0'.repeat(64) });
    await webhook(request, event, 401, { 'x-auth-webhook-id': randomUUID() });
    assert.equal(catalog.calls, calls);
    gameMeta.status = 'disabled';
    catalog.unavailable = true;
    const stale = await admin('services');
    assert.deepEqual(stale, { ...changed, stale: true });
    await admin('services/sync', 503, 'POST');
    await webhook(request, { ...event, id: randomUUID(), occurredAt: new Date(0).toISOString() }, 503);
    await webhook(request, { ...event, id: randomUUID(), data: { ...event.data, serviceId: randomUUID() } }, 503);
    await request('/profile', 200, { token });
    await webhook(request, event, 503);
    assert.equal((await db.query('SELECT * FROM chat_catalog_receipts')).rowCount, 0);
    await request('/profile', 401, { token });
    await request('/profile', 200, { token: peer.token });
    await exchange('member', 'game', 403);
    await stream.wait('closed');

    catalog.unavailable = false;
    const retries = catalog.calls;
    await Promise.all([webhook(request, event, 204), webhook(request, event, 204)]);
    assert.equal(catalog.calls, retries + 1);
    assert.equal((await db.query('SELECT * FROM chat_catalog_receipts')).rowCount, 1);
    await stream.wait('closed');
    const disabled = service(await control.snapshot(), 'game');
    assert.equal(disabled.status, 'disabled');
    assert.deepEqual(flags(disabled), off);
    await edit(admin, disabled, on, 403);
    await request('/profile', 401, { token });
    await exchange('member', 'game', 403);
    await request('/profile', 200, { token: peer.token });

    gameMeta.status = 'active';
    const restored = service(await admin('services/sync', 200, 'POST'), 'game');
    assert.deepEqual(flags(restored), off);
    const approved = service(await edit(admin, restored, on), 'game');
    const renewed = await exchange('member', 'game');
    // A late notification cannot overwrite a newer authoritative catalog.
    await webhook(request, { ...event, id: randomUUID() }, 204);
    await request('/profile', 200, { token: renewed.token });
    gameMeta.id = randomUUID();
    const replacement = service(await admin('services'), 'game');
    assert.equal(replacement.id, gameMeta.id);
    assert.deepEqual(flags(replacement), off);
    await edit(admin, approved, off, 404);
    await request('/profile', 401, { token: renewed.token });
    await exchange('member', 'game', 403);
    await request('/profile', 200, { token: peer.token });
  })));

test('feature edits close only affected SSE streams and preserve cross-service relationships and DMs', options, () =>
  isolated(configure => application(configure, async ({ admin, exchange, request, events, db }) => {
    const { token: alice } = await exchange('alice', 'game');
    const { token: bob } = await exchange('bob', 'game');
    const { token: aliceTodo } = await exchange('alice', 'todo');
    const { token: bobTodo } = await exchange('bob', 'todo');
    const get = (token, path, status = 200) => request(path, status, { token });
    const post = (token, path, body, status = 201) => request(path, status, { token, method: 'POST', body });
    const dm = body => ({ recipientAccountId: 'bob', body, clientMessageId: randomUUID() });
    const invite = { recipientAccountId: 'bob', type: 'game.invite', payload: { room: 'one' } };
    const pending = await post(alice, '/friend-requests', { accountId: 'bob' });
    await post(bob, '/friend-requests/' + pending.id + '/accept');
    const aliceGame = await events(alice);
    const bobGame = await events(bob);
    const unaffected = await events(bobTodo);
    await post(alice, '/extension-events', invite, 202);
    await bobGame.wait('extension.event');

    let game = service(await admin('services'), 'game');
    async function change(changes) {
      game = service(await edit(admin, game, { ...on, ...changes }), 'game');
    }
    await change({ presence: false });
    assert.deepEqual(flags(game), { ...on, presence: false, extensions: false });
    await Promise.all([aliceGame.wait('closed'), bobGame.wait('closed')]);
    await get(alice, '/profile');
    await get(bob, '/presence', 403);
    await post(bob, '/presence/heartbeat', { connectionId: bobGame.ready.connectionId }, 403);
    await request('/presence/preference', 403, { method: 'PATCH', token: bob, body: { status: 'away' } });
    assert.deepEqual((await get(bob, '/friends')).friends, [{ id: 'alice', name: 'alice', loginId: 'alice' }]);
    const quiet = await events(bob);
    assert.equal('connectionId' in quiet.ready, false);
    assert.deepEqual((await get(aliceTodo, '/presence')).presence, [
      { accountId: 'bob', status: 'online', services: ['todo'] },
    ]);
    await events(aliceTodo);
    await unaffected.wait('presence.changed', data => data.accountId === 'alice' && data.services.includes('todo'));
    const first = await post(aliceTodo, '/messages', dm('first'));
    await quiet.wait('message.created', data => data.id === first.id);
    await unaffected.wait('message.created', data => data.id === first.id);
    await post(bob, '/conversations/alice/read', { messageId: first.id });
    const { token: charlie } = await exchange('charlie', 'todo');
    const friendRequest = await post(charlie, '/friend-requests', { accountId: 'bob' });
    await quiet.wait('friend-request.created', data => data.id === friendRequest.id);
    assert.equal(quiet.events.some(event => event.type === 'presence.changed'), false);

    await change({ messages: false });
    await quiet.wait('closed');
    const sender = await events(alice);
    const recipient = await events(bob);
    await get(bob, '/messages/alice', 403);
    await get(bob, '/conversations', 403);
    await post(bob, '/conversations/alice/read', { messageId: first.id }, 403);
    await post(alice, '/messages', dm('forbidden'), 403);
    const second = await post(aliceTodo, '/messages', dm('second'));
    await unaffected.wait('message.created', data => data.id === second.id);
    await post(alice, '/extension-events', invite, 202);
    await recipient.wait('extension.event');
    assert.equal(recipient.events.some(event => event.type === 'message.created'), false);
    assert.equal(unaffected.events.some(event => event.type === 'extension.event'), false);

    await change({ extensions: false });
    await Promise.all([sender.wait('closed'), recipient.wait('closed')]);
    const denied = await post(alice, '/extension-events', invite, 403);
    assert.equal(denied.code, 'CHAT_FEATURE_DISABLED');
    await get(alice, '/presence');
    await get(bob, '/conversations');
    await change({ friends: false });
    assert.deepEqual(flags(game), { ...off, enabled: true });
    for (const path of ['/accounts/lookup?name=alice', '/friends', '/friend-requests', '/blocks',
      '/messages/alice', '/conversations', '/presence']) {
      assert.equal((await get(bob, path, 403)).code, 'CHAT_FEATURE_DISABLED');
    }
    await post(bob, '/blocks', { accountId: 'alice' }, 403);
    await get(bob, '/profile');
    const restricted = await events(bob);
    assert.equal('connectionId' in restricted.ready, false);

    await change({ enabled: false });
    await restricted.wait('closed');
    assert.deepEqual(flags(game), off);
    await get(alice, '/profile', 401);
    await get(bob, '/profile', 401);
    await exchange('alice', 'game', 403);
    const active = await db.query('SELECT service_key FROM chat_sessions WHERE revoked_at IS NULL');
    assert.deepEqual([...new Set(active.rows.map(row => row.service_key))].sort(), ['chat', 'todo']);
    const third = await post(aliceTodo, '/messages', dm('third'));
    await unaffected.wait('message.created', data => data.id === third.id);
    await change(on);
    await get(bob, '/profile', 401);
    const { token: fresh } = await exchange('bob', 'game');
    const history = await get(fresh, '/messages/alice');
    assert.deepEqual(history.messages.map(row => row.id), [third.id, second.id, first.id]);
    assert.equal((await get(fresh, '/conversations')).conversations[0].unreadCount, 2);
    assert.equal((await get(fresh, '/friend-requests')).incoming[0].id, friendRequest.id);

    // Simulate a committed policy change with the stream-close notice lost.
    // Redis still has the connection until the stream's next heartbeat.
    const stale = await events(fresh);
    assert.ok(stale.ready.connectionId);
    await db.query("UPDATE chat_service_policies SET presence=false, extensions=false WHERE service_key='game'");
    assert.deepEqual((await get(aliceTodo, '/presence')).presence[0].services, ['todo']);
    const fourth = await post(aliceTodo, '/messages', dm('fourth'));
    await stale.wait('message.created', data => data.id === fourth.id);
    await stale.wait('ready', data => !('connectionId' in data));
    await db.query(`UPDATE chat_service_policies SET enabled=false, friends=false, messages=false
                    WHERE service_key='game'`);
    await stale.wait('closed');
    assert.equal((await get(fresh, '/profile', 403)).code, 'CHAT_SERVICE_DISABLED');
    await get(bobTodo, '/profile');
  })));
