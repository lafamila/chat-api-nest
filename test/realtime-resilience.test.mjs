import assert from 'node:assert/strict';
import test from 'node:test';
import { Subject } from 'rxjs';

import { MessagesService } from '../dist/messages/messages.service.js';
import { builtinPolicy } from '../dist/policy/policy.service.js';
import { PresenceExpiryService } from '../dist/realtime/presence-expiry.service.js';
import { RealtimeService } from '../dist/realtime/realtime.service.js';
import { RedisService } from '../dist/realtime/redis.service.js';

const session = {
  id: 'session-1',
  account: { id: 'account-1', loginId: 'user', name: 'User' },
  serviceKey: 'game-platform',
  expiresAt: Date.now() + 60_000,
};
const activeSession = { activePolicy: async () => builtinPolicy };

class FakeRedis {
  interruptionsSubject = new Subject();
  ready = true;
  readyGeneration = 1;
  disconnectedGeneration = 0;

  async subscribe() {}
  async unsubscribe() {}
  async publish() {}
  isSubscriberReady() { return this.ready; }
  realtimeEpoch() { return { ready: this.readyGeneration, disconnected: this.disconnectedGeneration }; }
  interruptions() { return this.interruptionsSubject.asObservable(); }
  interrupt() {
    this.ready = false;
    this.disconnectedGeneration += 1;
    this.interruptionsSubject.next(this.disconnectedGeneration);
  }
}

class FakePresence {
  connectCalls = 0;
  disconnectCalls = 0;
  heartbeatCalls = 0;
  concurrentHeartbeats = 0;
  maxConcurrentHeartbeats = 0;
  heartbeatImpl = async () => {};

  async connect() { this.connectCalls += 1; }
  async disconnect() { this.disconnectCalls += 1; }
  async heartbeat(...args) {
    this.heartbeatCalls += 1;
    this.concurrentHeartbeats += 1;
    this.maxConcurrentHeartbeats = Math.max(this.maxConcurrentHeartbeats, this.concurrentHeartbeats);
    try {
      return await this.heartbeatImpl(...args);
    } finally {
      this.concurrentHeartbeats -= 1;
    }
  }
  heartbeatSeconds() { return 0.01; }
  async viewFor(accountId) { return { accountId, status: 'offline', services: [] }; }
  async hasVisibleService() { return true; }
}

class FakeDb {
  async query() { return { rows: [], rowCount: 0 }; }
}

function subscribe(service) {
  const events = [];
  let resolveComplete;
  let rejectComplete;
  const completed = new Promise((resolve, reject) => {
    resolveComplete = resolve;
    rejectComplete = reject;
  });
  service.stream(session).subscribe({
    next: (event) => events.push(event.data),
    complete: resolveComplete,
    error: rejectComplete,
  });
  return { events, completed };
}

test('subscriber interruption closes local SSE and ready exposes the Redis epoch', async () => {
  const redis = new FakeRedis();
  const presence = new FakePresence();
  const service = new RealtimeService(redis, presence, new FakeDb(), activeSession);
  const stream = subscribe(service);
  await waitFor(() => stream.events.some((event) => event.type === 'ready'));
  const ready = stream.events.find((event) => event.type === 'ready');
  assert.deepEqual(ready.data.realtimeEpoch, { ready: 1, disconnected: 0 });

  redis.interrupt();
  await stream.completed;
  assert.equal(presence.disconnectCalls, 1);
  assert.equal(service.accountStreams.has(session.account.id), false);
});

test('a missed revocation discovered by heartbeat closes the stream', async () => {
  const redis = new FakeRedis();
  const presence = new FakePresence();
  presence.heartbeatImpl = async () => { throw new Error('presence missing'); };
  let active = true;
  const service = new RealtimeService(redis, presence, new FakeDb(), {
    activePolicy: async () => active ? builtinPolicy : null,
  });
  const stream = subscribe(service);
  await waitFor(() => stream.events.some(event => event.type === 'ready'));
  active = false;
  await stream.completed;
  assert.equal(presence.connectCalls, 1);
  assert.equal(presence.disconnectCalls, 1);
});

test('an interruption before subscription cannot leave a stale ready stream', async () => {
  const redis = new FakeRedis();
  const presence = new FakePresence();
  const service = new RealtimeService(redis, presence, new FakeDb(), activeSession);
  redis.interrupt();
  const stream = subscribe(service);
  await stream.completed;
  await sleep(0);
  assert.equal(stream.events.some(event => event.type === 'ready'), false);
  assert.equal(service.accountStreams.size, 0);
  assert.equal(presence.connectCalls, 0);
  assert.equal(presence.disconnectCalls, 0);
});

test('database failure during session revalidation closes SSE without an unhandled rejection', async () => {
  const redis = new FakeRedis();
  const presence = new FakePresence();
  let available = true;
  const service = new RealtimeService(redis, presence, new FakeDb(), {
    activePolicy: async () => {
      if (!available) throw new Error('database unavailable');
      return builtinPolicy;
    },
  });
  const stream = subscribe(service);
  await waitFor(() => stream.events.some(event => event.type === 'ready'));
  available = false;
  await stream.completed;
  assert.equal(presence.heartbeatCalls, 0);
  assert.equal(presence.disconnectCalls, 1);
  assert.equal(service.accountStreams.size, 0);
});

test('heartbeat catches missed revocation even while the Redis presence record survives', async () => {
  const redis = new FakeRedis();
  const presence = new FakePresence();
  let active = true;
  const service = new RealtimeService(redis, presence, new FakeDb(), { activePolicy: async () => active ? builtinPolicy : null });
  const stream = subscribe(service);
  await waitFor(() => presence.heartbeatCalls > 0);
  active = false;
  await stream.completed;
  assert.equal(presence.connectCalls, 1);
  assert.equal(presence.disconnectCalls, 1);
});

test('initial presence publication failure is reported through the stream', async () => {
  const presence = new FakePresence();
  const service = new RealtimeService(new FakeRedis(), presence, {
    query: async () => { throw new Error('presence database unavailable'); },
  }, activeSession);
  const stream = subscribe(service);
  await assert.rejects(stream.completed, /presence database unavailable/);
  assert.equal(service.accountStreams.size, 0);
});

test('a heartbeat completing after teardown publishes the final offline state', async () => {
  const redis = new FakeRedis();
  const presence = new FakePresence();
  let online = false;
  let finishHeartbeat;
  let finishTeardown;
  presence.connect = async () => { presence.connectCalls++; online = true; };
  presence.disconnect = async () => {
    presence.disconnectCalls++;
    online = false;
    if (presence.disconnectCalls === 1) {
      await new Promise(resolve => { finishTeardown = resolve; });
    }
  };
  presence.heartbeatImpl = () => new Promise(resolve => {
    finishHeartbeat = () => { online = true; resolve(); };
  });
  const service = new RealtimeService(redis, presence, new FakeDb(), activeSession);
  const views = [];
  service.publishPresence = async () => { views.push(online ? 'online' : 'offline'); };
  const stream = subscribe(service);
  await waitFor(() => presence.heartbeatCalls === 1);
  views.length = 0;
  redis.interrupt();
  await stream.completed;
  finishHeartbeat();
  finishTeardown();
  await waitFor(() => presence.disconnectCalls === 2 && views.at(-1) === 'offline');
  assert.equal(online, false);
  assert.equal(views.at(-1), 'offline');
});

test('heartbeats never overlap and recreate missing presence for an active session', async () => {
  const redis = new FakeRedis();
  const presence = new FakePresence();
  let rejectHeartbeat;
  presence.heartbeatImpl = () => new Promise((_resolve, reject) => { rejectHeartbeat = reject; });
  const service = new RealtimeService(redis, presence, new FakeDb(), activeSession);
  const stream = subscribe(service);
  await waitFor(() => presence.heartbeatCalls === 1);
  await sleep(35);
  assert.equal(presence.heartbeatCalls, 1);
  assert.equal(presence.maxConcurrentHeartbeats, 1);
  rejectHeartbeat(new Error('expired key'));
  await waitFor(() => presence.connectCalls === 2);
  redis.interrupt();
  await stream.completed;
});

test('Redis publish is bounded when the transport never settles', async () => {
  const previous = process.env.REDIS_COMMAND_TIMEOUT_MS;
  process.env.REDIS_COMMAND_TIMEOUT_MS = '20';
  const redis = new RedisService();
  redis.command.publish = () => new Promise(() => {});
  const started = Date.now();
  await assert.rejects(redis.publish('test', {}), /timed out/);
  assert.ok(Date.now() - started < 500);
  if (previous === undefined) delete process.env.REDIS_COMMAND_TIMEOUT_MS;
  else process.env.REDIS_COMMAND_TIMEOUT_MS = previous;
});

test('presence expiry reconciliation drains full batches within its budget', async () => {
  const previous = process.env.PRESENCE_REAPER_BUDGET_MS;
  process.env.PRESENCE_REAPER_BUDGET_MS = '1000';
  let calls = 0;
  const presence = {
    heartbeatSeconds: () => 1,
    async reapExpiredAccounts() {
      calls += 1;
      return calls < 3 ? Array.from({ length: 100 }, (_, index) => `account-${calls}-${index}`) : [];
    },
  };
  let published = 0;
  const reaper = new PresenceExpiryService(
    { acquireLease: async () => true },
    presence,
    { publishPresence: async () => { published += 1; } },
  );
  await reaper.reapNow();
  assert.equal(calls, 3);
  assert.equal(published, 200);
  if (previous === undefined) delete process.env.PRESENCE_REAPER_BUDGET_MS;
  else process.env.PRESENCE_REAPER_BUDGET_MS = previous;
});

test('message cursor rejects values above PostgreSQL bigint range', async () => {
  const messages = new MessagesService(
    { query: async () => { throw new Error('database should not be queried'); } },
    { assertFriends: async () => {} },
    {},
  );
  const cursor = Buffer.from(JSON.stringify({ sequence: '9223372036854775808' })).toString('base64url');
  await assert.rejects(messages.history('a', 'b', 10, cursor), /Invalid cursor/);
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error('Timed out waiting for condition');
}
