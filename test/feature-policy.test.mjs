import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { Reflector } from '@nestjs/core';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { NEVER } from 'rxjs';
import { AuthService } from '../dist/auth/auth.service.js';
import { SERVICE_CLAIM } from '../dist/auth/auth.types.js';
import { SessionController } from '../dist/auth/session.controller.js';
import { SessionGuard } from '../dist/auth/session.guard.js';
import { SessionService } from '../dist/auth/session.service.js';
import { ExtensionEventsController } from '../dist/messages/extension-events.controller.js';
import { MessagesController } from '../dist/messages/messages.controller.js';
import { builtinPolicy, PolicyService } from '../dist/policy/policy.service.js';
import { PresenceService } from '../dist/realtime/presence.service.js';
import { RealtimeController } from '../dist/realtime/realtime.controller.js';
import { RealtimeService } from '../dist/realtime/realtime.service.js';
import { SocialController } from '../dist/social/social.controller.js';

const status = code => error => error.getStatus() === code;
const session = serviceKey => ({
  id: 'session-' + serviceKey, serviceKey, expiresAt: Date.now() + 60_000,
  account: { id: 'recipient', name: 'Recipient', loginId: null },
});

test('exchange binds the signed service to its audience and locks DB admission before either write', async t => {
  const issuer = 'https://auth.example';
  const env = { AUTH_ISSUER_URL: issuer, AUTH_ALLOWED_SERVICE_KEYS: 'unknown,disabled,chat' };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const auth = new AuthService();
  auth.jwks = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const writes = [];
  const tx = {
    async query(sql, params) {
      if (sql.includes('FROM chat_service_policies')) {
        assert.match(sql, /FOR SHARE/);
        const [key] = params;
        return { rows: key === 'unknown' ? [] : [{ ...builtinPolicy, enabled: key === 'approved' }] };
      }
      writes.push(sql);
      return { rows: [{ id: 'id', service_key: params[2], account_id: 'me', expires_at: params[3] }] };
    },
  };
  const db = { transaction: async fn => fn(tx) };
  const sessions = new SessionService(db, new PolicyService(db));
  const controller = new SessionController(auth, sessions, {});
  async function exchange(key, overrides = {}) {
    const jwt = await new SignJWT({
      sub: 'me', iss: issuer, exp: Math.floor(Date.now() / 1000) + 60, aud: 'service:' + key,
      [SERVICE_CLAIM]: { key, permission: 'visitor' }, name: 'Me', preferred_username: 'me',
      ...overrides,
    }).setProtectedHeader({ alg: 'RS256' }).sign(privateKey);
    return controller.exchange({ headers: { authorization: 'Bearer ' + jwt } });
  }
  for (const claims of [{ aud: 'service:other' }, { aud: undefined }, { iss: 'wrong' }, { exp: 1 }, { exp: undefined }]) {
    await assert.rejects(exchange('approved', claims), status(401));
  }
  await assert.rejects(exchange('chat'), status(401));
  await assert.rejects(exchange('unknown'), status(403));
  await assert.rejects(exchange('disabled'), status(403));
  assert.equal(writes.length, 0);
  assert.equal((await exchange('approved')).serviceKey, 'approved');
  assert.equal(writes.length, 2);
  const internal = await sessions.exchange({
    accountId: 'me', name: 'Me', loginId: null, permission: 'visitor', serviceKey: 'chat', expiresAt: Date.now() + 60_000,
  });
  assert.equal(internal.session.serviceKey, 'chat');
});

function context(controller, method, authorization) {
  const request = { headers: { authorization } };
  return {
    getClass: () => controller,
    getHandler: () => controller.prototype[method],
    switchToHttp: () => ({ getRequest: () => request }),
  };
}

test('every protected API rechecks the requested feature, including dependent flags on inconsistent rows', async () => {
  let policy;
  const db = {
    one: async () => ({ id: 'id', account_id: 'me', service_key: 'game', expires_at: new Date(Date.now() + 60_000) }),
    query: async () => ({ rows: policy ? [policy] : [] }),
  };
  const guard = new SessionGuard(new SessionService(db, new PolicyService(db)), {}, new Reflector());
  class Unclassified { endpoint() {} }
  policy = builtinPolicy;
  for (const header of [undefined, 'Bearer opaque']) {
    await assert.rejects(guard.canActivate(context(Unclassified, 'endpoint', header)), status(403));
  }
  const groups = [
    [SocialController, ['profile', 'updateProfile'], []],
    [SessionController, ['revoke'], []],
    [RealtimeController, ['events'], []],
    [SocialController, ['lookup', 'listRequests', 'createRequest', 'accept', 'reject', 'cancel',
      'friends', 'removeFriend', 'blocks', 'block', 'unblock'], ['friends']],
    [MessagesController, ['send', 'history', 'conversations', 'markRead'], ['friends', 'messages']],
    [RealtimeController, ['list', 'preference', 'heartbeat'], ['friends', 'presence']],
    [ExtensionEventsController, ['send'], ['friends', 'presence', 'extensions']],
  ];
  for (const [controller, methods, depends] of groups) {
    for (const method of methods) {
      for (const off of ['unknown', 'enabled', 'friends', 'messages', 'presence', 'extensions']) {
        policy = off === 'unknown' ? null : { ...builtinPolicy, [off]: false };
        const result = guard.canActivate(context(controller, method, 'Bearer opaque'));
        const label = controller.name + '.' + method + ' with ' + off + ' off';
        if (['unknown', 'enabled', ...depends].includes(off)) await assert.rejects(result, status(403), label);
        else assert.equal(await result, true, label);
      }
    }
  }
});

test('the web session is only used when Authorization is absent; web child tokens are not bearer sessions', async () => {
  let cookies = 0;
  const guard = new SessionGuard({
    requireToken: async token => {
      if (token !== 'opaque' && token !== 'child') throw new Error('invalid session');
      return session(token === 'child' ? 'chat' : 'game');
    },
  }, { requireChat: async () => { cookies++; return session('chat'); } }, new Reflector());
  const check = header => guard.canActivate(context(SocialController, 'friends', header));
  for (const header of ['', 'Basic abc', 'Bearer ', 'Bearer opaque  extra', 'Bearer child']) {
    await assert.rejects(check(header), status(401));
  }
  await assert.rejects(check('Bearer expired'), /invalid session/);
  assert.equal(await check('Bearer opaque'), true);
  assert.equal(cookies, 0);
  assert.equal(await check(undefined), true);
  assert.equal(cookies, 1);
});

test('Redis fanout rechecks each live session even if a policy close notification was lost', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const policies = new Map([
    ['game', builtinPolicy],
    ['todo', { ...builtinPolicy, presence: false }],
  ]);
  const connected = new Set();
  let blocked = false;
  let visible = true;
  let receive;
  const redis = {
    isSubscriberReady: () => true, realtimeEpoch: () => ({ ready: 1, disconnected: 0 }),
    interruptions: () => NEVER,
    subscribe: async (_, fn) => { receive = fn; },
    publish: async (_, envelope) => receive(JSON.stringify(envelope)),
  };
  const presence = {
    heartbeatSeconds: () => 1, heartbeat: async () => {},
    connect: async (_, id) => { connected.add(id); },
    disconnect: async (_, id) => { connected.delete(id); },
    hasVisibleService: async () => visible,
    viewFor: async accountId => ({ accountId, status: 'offline', services: [] }),
  };
  const db = { query: async sql => ({
    rows: [], rowCount: sql.includes('SELECT 1 FROM friendships') ? Number(!blocked) : Number(blocked),
  }) };
  const realtime = new RealtimeService(redis, presence, db, {
    activePolicy: async (_, __, key) => policies.get(key) ?? null,
  });
  await realtime.onModuleInit();
  function open(key) {
    const events = [];
    const sub = realtime.stream(session(key)).subscribe(event => events.push(event.data));
    t.after(() => sub.unsubscribe());
    return { events, sub, types: () => events.map(event => event.type) };
  }
  const game = open('game');
  const todo = open('todo');
  const unknown = open('unknown');
  await settle();
  assert.equal(unknown.sub.closed, true);
  assert.equal(connected.size, 1);
  assert.ok(connected.has(game.events[0].data.connectionId));
  assert.equal('connectionId' in todo.events[0].data, false);
  assert.equal('heartbeatIntervalSeconds' in todo.events[0].data, false);
  async function send(type, kind, serviceKey) {
    await realtime.publishToAccounts(['recipient'], type, { serviceKey, senderAccountId: 'peer' },
      kind ? { kind, actorAccountId: 'peer', serviceKey } : undefined);
    await settle();
  }
  await send('friend-request.created', 'notBlocked');
  await send('message.created', 'relationship');
  await send('conversation.read', 'relationship');
  await send('presence.changed', 'relationshipPresence');
  await send('extension.event', 'visibleSameService', 'game');
  await send('extension.event', 'visibleSameService', 'todo');
  assert.deepEqual(todo.types(), ['ready', 'friend-request.created', 'message.created', 'conversation.read']);
  assert.deepEqual(game.types(), [...todo.types(), 'presence.changed', 'extension.event']);
  assert.deepEqual(game.events.at(-2).data, { accountId: 'peer', status: 'offline', services: [] });

  game.events.length = todo.events.length = 0;
  policies.set('todo', builtinPolicy);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(connected.size, 2);
  assert.ok(connected.has(todo.events[0].data.connectionId));
  game.events.length = todo.events.length = 0;
  await send('extension.event', 'visibleSameService', 'game');
  await send('extension.event');
  await send('unknown.event');
  await send('message.created');
  visible = false;
  await send('extension.event', 'visibleSameService', 'game');
  blocked = true;
  await send('message.created', 'relationship');
  await send('friend-request.created', 'notBlocked');
  await send('presence.changed', 'relationshipPresence');
  assert.deepEqual(game.types(), ['extension.event']);
  assert.deepEqual(todo.types(), []);
  blocked = false;
  visible = true;

  policies.set('game', { ...builtinPolicy, presence: false, messages: false });
  await send('extension.event', 'visibleSameService', 'game');
  await send('message.created', 'relationship');
  await send('conversation.read', 'relationship');
  await send('presence.changed', 'relationshipPresence');
  await send('friend.removed');
  assert.deepEqual(game.types(), ['extension.event', 'friend.removed']);
  assert.deepEqual(todo.types(), ['message.created', 'conversation.read', 'presence.changed', 'friend.removed']);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(connected.size, 1);
  assert.equal(game.sub.closed, false);
  assert.equal('connectionId' in game.events.at(-1).data, false);
  policies.set('game', { ...builtinPolicy, friends: false });
  await send('friend.removed');
  await send('message.created', 'relationship');
  assert.equal(game.events.at(-1).type, 'ready');
  policies.delete('game');
  await send('relationship.blocked');
  assert.equal(game.sub.closed, true);
  assert.equal(todo.sub.closed, false);
  policies.set('todo', { ...builtinPolicy, enabled: false });
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(todo.sub.closed, true);
  assert.equal(connected.size, 0);
});

test('presence views discard stale Redis records before aggregating services or authorizing extensions', async () => {
  let preference = 'online';
  const keys = ['approved', 'disabled', 'missing', 'expired', 'revoked', 'mismatch', 'hidden'];
  const redis = {
    key: key => key,
    async commandArgs([command, key]) {
      if (command === 'ZRANGE') return keys;
      if (command === 'GET') {
        const id = key.split(':').at(-1);
        return JSON.stringify({ accountId: 'peer', sessionId: id, serviceKey: id, connectionId: id });
      }
    },
  };
  const db = {
    async one(sql, [id, accountId]) {
      if (sql.includes('presence_preference')) return { presence_preference: preference };
      assert.equal(accountId, 'peer');
      assert.match(sql, /revoked_at IS NULL/);
      assert.match(sql, /expires_at > now\(\) AND source_expires_at > now\(\)/);
      if (id === 'expired' || id === 'revoked') return;
      return { service_key: id === 'mismatch' ? 'approved' : id };
    },
    async query(_, [key]) {
      if (key === 'missing') return { rows: [] };
      return { rows: [{ ...builtinPolicy, enabled: key !== 'disabled', presence: key !== 'hidden' }] };
    },
  };
  const presence = new PresenceService(redis, db, new SessionService(db, new PolicyService(db)));
  assert.deepEqual(await presence.viewFor('peer'), { accountId: 'peer', status: 'online', services: ['approved'] });
  assert.equal(await presence.hasVisibleService('peer', 'hidden'), false);
  keys.shift();
  assert.deepEqual(await presence.viewFor('peer'), { accountId: 'peer', status: 'offline', services: [] });
  keys.push('approved');
  preference = 'invisible';
  assert.deepEqual(await presence.viewFor('peer'), { accountId: 'peer', status: 'offline', services: [] });
});
