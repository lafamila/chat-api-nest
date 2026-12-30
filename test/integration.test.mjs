import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';

const enabled = process.env.CHAT_INTEGRATION_TESTS === '1';
const databaseUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? 'redis://localhost:6379';
const redisPrefix = process.env.TEST_REDIS_PREFIX ?? `chat:test:${process.pid}:${randomUUID()}`;

test('chat API security, social, messaging, presence and realtime integration', { skip: !enabled }, async (t) => {
  assert.ok(databaseUrl, 'TEST_DATABASE_URL is required for integration tests');
  const databaseName = new URL(databaseUrl).pathname.replace(/^\//, '');
  assert.match(databaseName, /test/i, 'TEST_DATABASE_URL database name must contain "test"');

  const { exportJWK, generateKeyPair, SignJWT } = await import('jose');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(publicKey);
  Object.assign(publicJwk, { kid: 'chat-test-key', alg: 'RS256', use: 'sig' });

  const directoryAccount = {
    id: 'account-directory-only',
    loginId: 'DirectoryUser',
    name: 'Directory Person',
    email: 'must-not-leak@example.com',
    status: 'active',
    isSuperAdmin: true,
    permissionKey: 'visitor',
  };
  const directoryCalls = [];
  const authServer = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/oauth/jwks') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }
    if (url.pathname === '/api/internal/service-accounts/search') {
      directoryCalls.push({
        keyId: request.headers['x-auth-service-key-id'],
        secret: request.headers['x-auth-service-secret'],
        query: Object.fromEntries(url.searchParams),
      });
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify([directoryAccount]));
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await listen(authServer);
  let app;
  let pg;
  let redis;
  t.after(async () => {
    if (app) await app.close().catch(() => undefined);
    if (redis?.isOpen) {
      for await (const keys of redis.scanIterator({ MATCH: `${redisPrefix}:*`, COUNT: 100 })) {
        const batch = Array.isArray(keys) ? keys : [keys];
        if (batch.length > 0) await redis.del(batch);
      }
      await redis.quit().catch(() => undefined);
    }
    if (pg) {
      await pg.query(`
        TRUNCATE conversation_reads, direct_messages, account_blocks, friendships,
                 friend_requests, chat_sessions, chat_accounts
        RESTART IDENTITY CASCADE
      `).catch(() => undefined);
      await pg.end().catch(() => undefined);
    }
    await closeServer(authServer);
  });
  const authPort = authServer.address().port;
  const issuer = `http://127.0.0.1:${authPort}`;

  Object.assign(process.env, {
    DATABASE_URL: databaseUrl,
    REDIS_URL: redisUrl,
    REDIS_PREFIX: redisPrefix,
    AUTH_ISSUER_URL: issuer,
    AUTH_API_BASE_URL: issuer,
    AUTH_JWKS_URL: `${issuer}/oauth/jwks`,
    AUTH_ALLOWED_SERVICE_KEYS: 'game-platform,todo',
    AUTH_SERVICE_KEY: 'chat',
    AUTH_SERVICE_KEY_ID: 'chat-search-key',
    AUTH_SERVICE_SECRET: 'chat-search-secret',
    CHAT_SESSION_TTL_SECONDS: '60',
    PRESENCE_TTL_SECONDS: '2',
    PRESENCE_HEARTBEAT_SECONDS: '1',
    CHAT_RATE_LIMIT_PER_MINUTE: '1000',
    CHAT_EXCHANGE_RATE_LIMIT_PER_MINUTE: '1000',
  });

  const [{ NestFactory }, { AppModule }, { RealtimeService }, { Client }, { createClient }] = await Promise.all([
    import('@nestjs/core'),
    import('../dist/app.module.js'),
    import('../dist/realtime/realtime.service.js'),
    import('pg'),
    import('redis'),
  ]);
  app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  const appPort = app.getHttpServer().address().port;
  const baseUrl = `http://127.0.0.1:${appPort}`;

  pg = new Client({ connectionString: databaseUrl });
  await pg.connect();
  await pg.query(`
    TRUNCATE conversation_reads, direct_messages, account_blocks, friendships,
             friend_requests, chat_sessions, chat_accounts
    RESTART IDENTITY CASCADE
  `);
  redis = createClient({ url: redisUrl });
  await redis.connect();
  for await (const keys of redis.scanIterator({ MATCH: `${redisPrefix}:*`, COUNT: 100 })) {
    const batch = Array.isArray(keys) ? keys : [keys];
    if (batch.length > 0) await redis.del(batch);
  }

  async function authToken({
    accountId,
    loginId,
    name,
    serviceKey = 'game-platform',
    audience = `service:${serviceKey}`,
    claimKey = serviceKey,
    expiresIn = 120,
    signingKey = privateKey,
    keyId = 'chat-test-key',
  }) {
    return new SignJWT({
      preferred_username: loginId,
      name,
      'https://lafamila.xyz/claims/service': { key: claimKey, permission: 'visitor', permissionSchemaVersion: 1 },
    })
      .setProtectedHeader({ alg: 'RS256', kid: keyId })
      .setIssuer(issuer)
      .setSubject(accountId)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(`${expiresIn}s`)
      .sign(signingKey);
  }

  async function request(path, { token, auth, method = 'GET', body } = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(token || auth ? { authorization: `Bearer ${token ?? auth}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  }

  async function exchange(input) {
    const auth = await authToken(input);
    const response = await request('/api/session/exchange', { auth, method: 'POST' });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(typeof response.body.token, 'string');
    assert.equal(typeof response.body.sessionId, 'string');
    assert.equal(response.body.serviceKey, input.serviceKey ?? 'game-platform');
    assert.ok(Number.isFinite(Date.parse(response.body.expiresAt)));
    assert.deepEqual(response.body.account, {
      id: input.accountId,
      loginId: input.loginId,
      name: input.name,
    });
    return response.body;
  }

  const alice = { accountId: 'account-alice', loginId: 'alice', name: 'Alice' };
  const bob = { accountId: 'account-bob', loginId: 'bob', name: 'Bob' };
  const charlie = { accountId: 'account-charlie', loginId: 'charlie', name: 'Charlie' };
  const aliceGame = await exchange(alice);
  const bobGame = await exchange(bob);
  const bobTodo = await exchange({ ...bob, serviceKey: 'todo' });
  const charlieGame = await exchange(charlie);

  await t.test('strict JWT exchange and source expiry', async () => {
    const wrongAudience = await authToken({ ...alice, audience: 'service:unknown' });
    assert.equal((await request('/api/session/exchange', { auth: wrongAudience, method: 'POST' })).status, 401);
    const mismatchedClaim = await authToken({ ...alice, claimKey: 'todo' });
    assert.equal((await request('/api/session/exchange', { auth: mismatchedClaim, method: 'POST' })).status, 401);
    const { privateKey: attackerKey } = await generateKeyPair('RS256');
    const badSignature = await authToken({ ...alice, signingKey: attackerKey });
    assert.equal((await request('/api/session/exchange', { auth: badSignature, method: 'POST' })).status, 401);

    const shortAuth = await authToken({ ...charlie, expiresIn: 2 });
    const shortSession = await request('/api/session/exchange', { auth: shortAuth, method: 'POST' });
    assert.equal(shortSession.status, 201);
    assert.ok(Date.parse(shortSession.body.expiresAt) <= Date.now() + 2100);
    await sleep(2200);
    assert.equal((await request('/api/profile', { token: shortSession.body.token })).status, 401);
  });

  await t.test('global exact directory lookup projects no privileged fields', async () => {
    const result = await request('/api/accounts/lookup?loginId=directoryuser', { token: aliceGame.token });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {
      accounts: [{ id: directoryAccount.id, loginId: directoryAccount.loginId, name: directoryAccount.name }],
    });
    assert.deepEqual(directoryCalls.at(-1), {
      keyId: 'chat-search-key',
      secret: 'chat-search-secret',
      query: { serviceKey: 'chat', q: 'directoryuser', exactMatch: 'loginId' },
    });
    const stored = await pg.query('SELECT account_id, login_id, name FROM chat_accounts WHERE account_id = $1', [directoryAccount.id]);
    assert.deepEqual(stored.rows[0], {
      account_id: directoryAccount.id,
      login_id: directoryAccount.loginId,
      name: directoryAccount.name,
    });
  });

  let friendRequestId;
  await t.test('friend request lifecycle and exact account isolation', async () => {
    const created = await request('/api/friend-requests', {
      token: aliceGame.token,
      method: 'POST',
      body: { accountId: bob.accountId },
    });
    assert.equal(created.status, 201);
    friendRequestId = created.body.id;
    const listed = await request('/api/friend-requests', { token: bobGame.token });
    assert.equal(listed.body.incoming[0].id, friendRequestId);
    assert.equal((await request(`/api/friend-requests/${friendRequestId}/accept`, {
      token: bobGame.token,
      method: 'POST',
    })).status, 201);
    const friends = await request('/api/friends', { token: aliceGame.token });
    assert.deepEqual(friends.body.friends, [{ id: bob.accountId, loginId: bob.loginId, name: bob.name }]);
  });

  await t.test('idempotent messages, sequence cursors and microsecond-safe reads', async () => {
    const first = await request('/api/messages', {
      token: aliceGame.token,
      method: 'POST',
      body: { recipientAccountId: bob.accountId, clientMessageId: 'alice-1', body: 'hello' },
    });
    assert.equal(first.status, 201);
    assert.equal(first.body.idempotentReplay, false);

    const realtime = app.get(RealtimeService);
    const originalPublish = realtime.publishToAccounts.bind(realtime);
    realtime.publishToAccounts = async () => false;
    const durable = await request('/api/messages', {
      token: aliceGame.token,
      method: 'POST',
      body: { recipientAccountId: bob.accountId, clientMessageId: 'alice-publish-down', body: 'durable' },
    });
    assert.equal(durable.status, 201);
    realtime.publishToAccounts = originalPublish;
    const retried = await request('/api/messages', {
      token: aliceGame.token,
      method: 'POST',
      body: { recipientAccountId: bob.accountId, clientMessageId: 'alice-publish-down', body: 'durable' },
    });
    assert.equal(retried.status, 201);
    assert.equal(retried.body.id, durable.body.id);
    assert.equal(retried.body.idempotentReplay, true);

    const sameMicro = '2026-09-22 12:00:00.123456+00';
    const inserted = await pg.query(
      `INSERT INTO direct_messages (sender_account_id, recipient_account_id, client_message_id, body, created_at)
       VALUES ($1, $2, 'micro-1', 'one', $3), ($1, $2, 'micro-2', 'two', $3), ($1, $2, 'micro-3', 'three', $3)
       RETURNING id, sequence::text`,
      [alice.accountId, bob.accountId, sameMicro],
    );
    inserted.rows.sort((first, second) => Number(BigInt(first.sequence) - BigInt(second.sequence)));
    const seen = [];
    let cursor;
    for (let page = 0; page < 10; page += 1) {
      const history = await request(`/api/messages/${alice.accountId}?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, {
        token: bobGame.token,
      });
      assert.equal(history.status, 200);
      seen.push(...history.body.messages.map((message) => message.id));
      cursor = history.body.nextCursor;
      if (!cursor) break;
    }
    for (const row of inserted.rows) assert.ok(seen.includes(row.id), `missing message ${row.id}`);

    const newest = inserted.rows.at(-1);
    const read = await request(`/api/conversations/${alice.accountId}/read`, {
      token: bobGame.token,
      method: 'POST',
      body: { messageId: newest.id },
    });
    assert.equal(read.status, 201);
    assert.equal(read.body.sequence, newest.sequence);
    const conversations = await request('/api/conversations', { token: bobGame.token });
    const readerView = conversations.body.conversations.find((item) => item.peer.id === alice.accountId);
    assert.equal(readerView.unreadCount, 0);
    assert.equal(readerView.peerRead, undefined);
    const marker = await pg.query(
      'SELECT last_read_sequence::text FROM conversation_reads WHERE reader_account_id = $1 AND peer_account_id = $2',
      [bob.accountId, alice.accountId],
    );
    assert.equal(marker.rows[0].last_read_sequence, newest.sequence);

    const expected = { messageId: newest.id, sequence: newest.sequence };
    const firstPage = await request('/api/messages/' + bob.accountId + '?limit=1', { token: aliceGame.token });
    assert.deepEqual(firstPage.body.peerRead, expected);
    const older = await request('/api/messages/' + bob.accountId + '?cursor=' + encodeURIComponent(firstPage.body.nextCursor),
      { token: aliceGame.token });
    assert.equal(older.body.messages.some(message => message.id === newest.id), false);
    assert.deepEqual(older.body.peerRead, expected);
    assert.equal((await request('/api/messages/' + alice.accountId, { token: charlieGame.token })).status, 403);

    const aliceEvents = await openEvents(baseUrl, aliceGame.token);
    try {
      await aliceEvents.waitFor('ready');
      const replay = await request('/api/conversations/' + alice.accountId + '/read', {
        token: bobTodo.token, method: 'POST', body: { messageId: first.body.id },
      });
      assert.deepEqual(replay.body, read.body);
      const receipt = await aliceEvents.waitFor('conversation.read');
      assert.deepEqual(receipt.data, read.body);
    } finally {
      aliceEvents.abort();
      await aliceEvents.waitDone();
    }

    const otherRequest = await request('/api/friend-requests', {
      token: aliceGame.token, method: 'POST', body: { accountId: charlie.accountId },
    });
    assert.equal((await request('/api/friend-requests/' + otherRequest.body.id + '/accept', {
      token: charlieGame.token, method: 'POST',
    })).status, 201);
    const empty = await request('/api/messages/' + charlie.accountId, { token: aliceGame.token });
    assert.deepEqual(empty.body, { messages: [], nextCursor: null });
    const snapshot = await request('/api/conversations', { token: aliceGame.token });
    const find = id => snapshot.body.conversations.find(item => item.peer.id === id);
    assert.deepEqual(find(bob.accountId).peerRead, expected);
    assert.equal(find(charlie.accountId).peerRead, undefined);
    assert.equal((await request('/api/conversations/' + alice.accountId + '/read', {
      token: charlieGame.token, method: 'POST', body: { messageId: newest.id },
    })).status, 404);
    assert.equal((await request('/api/friends/' + charlie.accountId, {
      token: aliceGame.token, method: 'DELETE',
    })).status, 204);
  });

  await t.test('service-scoped extensions, aggregate logout and invisible privacy', async () => {
    const aliceEvents = await openEvents(baseUrl, aliceGame.token);
    const bobGameEvents = await openEvents(baseUrl, bobGame.token);
    const bobTodoEvents = await openEvents(baseUrl, bobTodo.token);
    await Promise.all([aliceEvents.waitFor('ready'), bobGameEvents.waitFor('ready'), bobTodoEvents.waitFor('ready')]);

    const extension = await request('/api/extension-events', {
      token: aliceGame.token,
      method: 'POST',
      body: { recipientAccountId: bob.accountId, type: 'game.invite', payload: { roomId: 'room-1' } },
    });
    assert.equal(extension.status, 202);
    await bobGameEvents.waitFor('extension.event');
    await sleep(250);
    assert.equal(bobTodoEvents.events.some((event) => event.type === 'extension.event'), false);

    const revoked = await request('/api/session/current', { token: bobGame.token, method: 'DELETE' });
    assert.equal(revoked.status, 204);
    await bobGameEvents.waitDone();
    await waitFor(async () => {
      const response = await request('/api/presence', { token: aliceGame.token });
      const view = response.body.presence.find((item) => item.accountId === bob.accountId);
      return view?.status === 'online' && view.services.length === 1 && view.services[0] === 'todo';
    });

    const bobGameAgain = await exchange(bob);
    const bobGameAgainEvents = await openEvents(baseUrl, bobGameAgain.token);
    await bobGameAgainEvents.waitFor('ready');
    assert.equal((await request('/api/presence/preference', {
      token: bobGameAgain.token,
      method: 'PATCH',
      body: { status: 'invalid' },
    })).status, 400);
    assert.equal((await request('/api/presence/preference', {
      token: bobGameAgain.token,
      method: 'PATCH',
      body: { status: 'invisible' },
    })).status, 200);
    await waitFor(async () => {
      const response = await request('/api/presence', { token: aliceGame.token });
      const view = response.body.presence.find((item) => item.accountId === bob.accountId);
      return view?.status === 'offline' && view.services.length === 0;
    });
    assert.equal((await request('/api/extension-events', {
      token: aliceGame.token,
      method: 'POST',
      body: { recipientAccountId: bob.accountId, type: 'game.invite', payload: {} },
    })).status, 403);

    bobGameAgainEvents.abort();
    bobTodoEvents.abort();
    aliceEvents.abort();
    await Promise.all([bobGameAgainEvents.waitDone(), bobTodoEvents.waitDone(), aliceEvents.waitDone()]);
  });

  await t.test('block/accept race cannot recreate friendship and blocks messaging', async () => {
    await pg.query("UPDATE chat_accounts SET presence_preference = 'online' WHERE account_id = $1", [bob.accountId]);
    assert.equal((await request(`/api/friends/${bob.accountId}`, { token: aliceGame.token, method: 'DELETE' })).status, 204);
    const pending = await request('/api/friend-requests', {
      token: bobTodo.token,
      method: 'POST',
      body: { accountId: alice.accountId },
    });
    assert.equal(pending.status, 201);
    await Promise.all([
      request(`/api/friend-requests/${pending.body.id}/accept`, { token: aliceGame.token, method: 'POST' }),
      request('/api/blocks', { token: aliceGame.token, method: 'POST', body: { accountId: bob.accountId } }),
    ]);
    const friendship = await pg.query(
      'SELECT 1 FROM friendships WHERE account_low = LEAST($1, $2) AND account_high = GREATEST($1, $2)',
      [alice.accountId, bob.accountId],
    );
    assert.equal(friendship.rowCount, 0);
    assert.equal((await request('/api/messages', {
      token: bobTodo.token,
      method: 'POST',
      body: { recipientAccountId: alice.accountId, clientMessageId: 'blocked-message', body: 'no' },
    })).status, 403);
    assert.deepEqual((await request('/api/friends', { token: aliceGame.token })).body.friends, []);
    assert.deepEqual((await request('/api/conversations', { token: aliceGame.token })).body.conversations, []);
    assert.equal((await request('/api/messages/' + bob.accountId, { token: aliceGame.token })).status, 403);
    assert.equal((await request('/api/messages/' + alice.accountId, { token: bobTodo.token })).status, 403);
  });

  await t.test('presence reaper publishes offline after a crashed connection TTL', async () => {
    await pg.query(
      `DELETE FROM account_blocks WHERE blocker_account_id IN ($1, $2) AND blocked_account_id IN ($1, $2)`,
      [alice.accountId, charlie.accountId],
    );
    await pg.query(
      `INSERT INTO friendships (account_low, account_high)
       VALUES (LEAST($1, $2), GREATEST($1, $2)) ON CONFLICT DO NOTHING`,
      [alice.accountId, charlie.accountId],
    );
    const aliceEvents = await openEvents(baseUrl, aliceGame.token);
    await aliceEvents.waitFor('ready');
    const connectionId = 'crashed-charlie';
    const expiresAt = Date.now() + 500;
    await redis.set(`${redisPrefix}:presence:connection:${connectionId}`, JSON.stringify({
      accountId: charlie.accountId,
      sessionId: charlieGame.sessionId,
      serviceKey: 'game-platform',
      connectionId,
    }), { PX: 500 });
    await redis.zAdd(`${redisPrefix}:presence:account:${charlie.accountId}`, [{ score: expiresAt, value: connectionId }]);
    await redis.zAdd(`${redisPrefix}:presence:expiries`, [{ score: expiresAt, value: charlie.accountId }]);
    const offline = await aliceEvents.waitFor('presence.changed', (event) => (
      event.data?.accountId === charlie.accountId && event.data?.status === 'offline'
    ), 4000);
    assert.deepEqual(offline.data.services, []);
    aliceEvents.abort();
    await aliceEvents.waitDone();
  });
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(25);
  }
  throw new Error('Timed out waiting for condition');
}

async function openEvents(baseUrl, token) {
  const controller = new AbortController();
  const events = [];
  let finished = false;
  let failure;
  const response = await fetch(`${baseUrl}/api/events`, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const done = (async () => {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = block.split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (data) events.push(JSON.parse(data));
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) failure = error;
    } finally {
      finished = true;
    }
  })();
  return {
    events,
    abort: () => controller.abort(),
    async waitDone(timeoutMs = 3000) {
      await Promise.race([done, sleep(timeoutMs).then(() => { throw new Error('SSE did not close'); })]);
      if (failure) throw failure;
    },
    async waitFor(type, predicate = () => true, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const event = events.find((candidate) => candidate.type === type && predicate(candidate));
        if (event) return event;
        if (failure) throw failure;
        if (finished) throw new Error(`SSE closed before ${type}`);
        await sleep(20);
      }
      throw new Error(`Timed out waiting for SSE event ${type}`);
    },
  };
}
