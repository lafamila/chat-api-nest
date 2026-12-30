import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { AuthService } from '../dist/auth/auth.service.js';
import { AuthDirectoryService } from '../dist/auth/auth-directory.service.js';
import { SessionService } from '../dist/auth/session.service.js';
import { DatabaseService } from '../dist/database/database.service.js';
import { PolicyService } from '../dist/policy/policy.service.js';
import { SocialService } from '../dist/social/social.service.js';
import { MessagesService } from '../dist/messages/messages.service.js';

test('social identity cache and forward migration on isolated PostgreSQL', {
  skip: process.env.CHAT_INTEGRATION_TESTS !== '1',
}, async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL is required');
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.match(url.pathname, /test/i, 'TEST_DATABASE_URL database name must contain "test"');
  const schema = `chat_identity_${randomUUID().replaceAll('-', '')}`;
  const control = new Client({ connectionString: url.href });
  await control.connect();
  const keys = ['DATABASE_URL', 'AUTH_ALLOWED_SERVICE_KEYS', 'AUTH_ISSUER_URL', 'AUTH_SERVICE_KEY',
    'AUTH_SERVICE_KEY_ID', 'AUTH_SERVICE_SECRET', 'AUTH_API_BASE_URL'];
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const previousFetch = globalThis.fetch;
  const databases = [];
  t.after(async () => {
    globalThis.fetch = previousFetch;
    for (const key of keys) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
    try {
      for (const database of databases) await database.onModuleDestroy();
      await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await control.end();
    }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  Object.assign(process.env, {
    DATABASE_URL: url.href, AUTH_ALLOWED_SERVICE_KEYS: 'game-platform', AUTH_ISSUER_URL: 'https://auth.example',
    AUTH_SERVICE_KEY: 'chat', AUTH_SERVICE_KEY_ID: 'test-key', AUTH_SERVICE_SECRET: 'test-secret',
    AUTH_API_BASE_URL: 'https://auth.example',
  });
  function database() {
    const db = new DatabaseService();
    databases.push(db);
    return db;
  }
  let db = database();
  await db.ready();

  await t.test('fresh schema allows nullable IDs', async () => {
    const column = await db.one(`SELECT attnotnull FROM pg_attribute
      WHERE attrelid = 'chat_accounts'::regclass AND attname = 'login_id'`);
    assert.equal(column.attnotnull, false);
  });

  await t.test('legacy NOT NULL upgrade preserves identities, sessions and social data', async () => {
    await db.query('ALTER TABLE chat_accounts ALTER COLUMN login_id SET NOT NULL');
    await db.query(`INSERT INTO chat_accounts (account_id, login_id, name) VALUES
      ('legacy-empty', '', 'Legacy Social'), ('legacy-local', 'real-local-id', 'Legacy Local')`);
    const priorSession = await new SessionService(db, new PolicyService(db)).exchange({
      accountId: 'legacy-local', loginId: 'real-local-id', name: 'Legacy Local',
      serviceKey: 'game-platform', expiresAt: Date.now() + 60_000,
    });
    await db.query(`INSERT INTO friend_requests (requester_account_id, recipient_account_id, status)
      VALUES ('legacy-empty', 'legacy-local', 'accepted')`);
    await db.query("INSERT INTO friendships (account_low, account_high) VALUES ('legacy-empty', 'legacy-local')");
    const message = await db.one(`INSERT INTO direct_messages
      (sender_account_id, recipient_account_id, client_message_id, body)
      VALUES ('legacy-empty', 'legacy-local', 'legacy-message', 'preserved') RETURNING id, sequence`);
    await db.query(`INSERT INTO conversation_reads
      (reader_account_id, peer_account_id, last_read_message_id, last_read_sequence)
      VALUES ('legacy-local', 'legacy-empty', $1, $2)`, [message.id, message.sequence]);
    await db.query(`INSERT INTO account_blocks (blocker_account_id, blocked_account_id)
      VALUES ('legacy-local', 'legacy-empty')`);
    const tables = ['chat_accounts', 'chat_sessions', 'friend_requests', 'friendships',
      'account_blocks', 'direct_messages', 'conversation_reads'];
    const before = {};
    for (const table of tables) before[table] = (await db.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
    before.chat_accounts.find(row => row.account_id === 'legacy-empty').login_id = null;
    // New instances exercise the startup upgrade twice, not the memoized ready promise.
    for (let attempt = 0; attempt < 2; attempt++) {
      db = database();
      await db.ready();
      for (const table of tables) {
        assert.deepEqual((await db.query(`SELECT * FROM ${table} ORDER BY 1`)).rows, before[table]);
      }
    }
    const restored = new SessionService(db, new PolicyService(db));
    assert.equal((await restored.requireToken(priorSession.token)).account.loginId, 'real-local-id');
  });

  const sessions = new SessionService(db, new PolicyService(db));
  const auth = new AuthService();
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  auth.jwks = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const sharedAlias = 'shared@example.test';
  async function exchangeSocial(accountId) {
    const token = await new SignJWT({
      preferred_username: sharedAlias, email: sharedAlias, name: 'Social Person',
      'https://lafamila.xyz/claims/local_login_id': null,
      'https://lafamila.xyz/claims/service': { key: 'game-platform', permission: 'visitor' },
    }).setProtectedHeader({ alg: 'RS256' }).setSubject(accountId).setIssuer('https://auth.example')
      .setAudience('service:game-platform').setExpirationTime('2m').sign(privateKey);
    return sessions.exchange(await auth.verifyAccessToken(token));
  }
  let firstSocial;
  let secondSocial;
  await t.test('two null cache identities do not conflict with a real email-shaped local ID', async () => {
    await db.query(`INSERT INTO chat_accounts (account_id, login_id, name)
      VALUES ('email-local', $1, 'Actual Local ID')`, [sharedAlias]);
    const oldSession = await sessions.exchange({
      accountId: 'social-1', loginId: 'old-display@example.test', name: 'Social Person',
      serviceKey: 'game-platform', expiresAt: Date.now() + 60_000,
    });
    firstSocial = await exchangeSocial('social-1');
    secondSocial = await exchangeSocial('social-2');
    for (const exchanged of [firstSocial, secondSocial, oldSession]) {
      assert.equal((await sessions.requireToken(exchanged.token)).account.loginId, null);
    }
    const stored = await db.query(`SELECT account_id, login_id FROM chat_accounts
      WHERE account_id IN ('social-1', 'social-2', 'email-local') ORDER BY account_id`);
    assert.deepEqual(stored.rows, [
      { account_id: 'email-local', login_id: sharedAlias },
      { account_id: 'social-1', login_id: null }, { account_id: 'social-2', login_id: null },
    ]);
    await assert.rejects(db.query(`INSERT INTO chat_accounts (account_id, login_id, name)
      VALUES ('duplicate-local', $1, 'Duplicate')`, [sharedAlias]), { code: '23505' });
  });

  const directory = new AuthDirectoryService(db);
  const realtime = { publishToAccounts: async () => true };
  const social = new SocialService(db, realtime, directory);
  await t.test('directory name results cache multiple null IDs and never match by email alias', async () => {
    globalThis.fetch = async () => Response.json([
      { id: 'directory-social-1', loginId: null, name: 'Directory Social', email: sharedAlias, status: 'active' },
      { id: 'directory-social-2', loginId: null, name: 'Directory Social', email: sharedAlias, status: 'active' },
    ]);
    assert.deepEqual(await social.lookup('email-local', { name: 'directory social' }), [
      { id: 'directory-social-1', loginId: null, name: 'Directory Social' },
      { id: 'directory-social-2', loginId: null, name: 'Directory Social' },
    ]);
    assert.deepEqual(await social.lookup('email-local', { loginId: sharedAlias }), []);
  });

  await t.test('social friendship and conversation responses retain nullable IDs and names', async () => {
    const request = await social.createRequest('social-1', 'social-2');
    const listed = await social.listRequests('social-2');
    assert.deepEqual(listed.incoming[0].requester, { id: 'social-1', loginId: null, name: 'Social Person' });
    assert.deepEqual(listed.incoming[0].recipient, { id: 'social-2', loginId: null, name: 'Social Person' });
    await social.acceptRequest('social-2', request.id);
    assert.deepEqual(await social.listFriends('social-1'), [{ id: 'social-2', loginId: null, name: 'Social Person' }]);
    const conversations = await new MessagesService(db, social, realtime).conversations('social-1');
    assert.deepEqual(conversations[0].peer, { id: 'social-2', loginId: null, name: 'Social Person' });
    assert.equal((await sessions.requireToken(firstSocial.token)).account.loginId, null);
    assert.equal((await sessions.requireToken(secondSocial.token)).account.loginId, null);
  });
});
