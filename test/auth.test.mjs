import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { AuthService } from '../dist/auth/auth.service.js';
import { SessionService } from '../dist/auth/session.service.js';
import { PolicyService } from '../dist/policy/policy.service.js';

const localLoginIdClaim = 'https://lafamila.xyz/claims/local_login_id';
const issuer = 'https://auth.example';

test('signed auth tokens distinguish actual local IDs from display usernames', async (t) => {
  const keys = ['AUTH_ISSUER_URL'];
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  });
  process.env.AUTH_ISSUER_URL = issuer;
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const service = new AuthService();
  service.jwks = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  async function verify(claims) {
    const token = await new SignJWT({
      name: 'Social Person',
      'https://lafamila.xyz/claims/service': { key: 'game-platform', permission: 'visitor' },
      ...claims,
    }).setProtectedHeader({ alg: 'RS256' }).setSubject('social-person')
      .setIssuer(issuer).setAudience('service:game-platform').setExpirationTime('2m').sign(privateKey);
    return service.verifyAccessToken(token);
  }

  await t.test('explicit null never falls back to preferred_username or email', async () => {
    const identity = await verify({
      [localLoginIdClaim]: null, preferred_username: 'shared@example.test', email: 'shared@example.test',
    });
    assert.equal(identity.loginId, null);
    assert.equal(identity.accountId, 'social-person');
    assert.equal(identity.name, 'Social Person');
  });
  await t.test('explicit local ID wins over the display alias', async () => {
    const identity = await verify({ [localLoginIdClaim]: 'real-local-id', preferred_username: 'display@example.test' });
    assert.equal(identity.loginId, 'real-local-id');
  });
  await t.test('explicit claim does not require a legacy display claim', async () => {
    assert.equal((await verify({ [localLoginIdClaim]: null })).loginId, null);
    assert.equal((await verify({ [localLoginIdClaim]: 'local-id' })).loginId, 'local-id');
  });
  await t.test('absent new claim retains legacy preferred_username behavior', async () => {
    assert.equal((await verify({ preferred_username: ' legacy-local-id ' })).loginId, 'legacy-local-id');
    assert.equal((await verify({ preferred_username: 'legacy@example.test' })).loginId, 'legacy@example.test');
    await assert.rejects(verify({ email: 'not-a-local-id@example.test' }), error => error.getStatus() === 401);
  });
  await t.test('malformed explicit claim fails closed instead of falling back', async () => {
    for (const value of ['', '  ', 42, false, [], {}]) {
      await assert.rejects(verify({ [localLoginIdClaim]: value, preferred_username: 'legacy-id' }),
        error => error.getStatus() === 401);
    }
  });
});

test('session exchange and revalidation preserve null loginId and the public name', async () => {
  const writes = [];
  const row = {
    id: 'session-id', account_id: 'social-person', login_id: null, name: 'Social Person',
    service_key: 'game-platform', expires_at: new Date(Date.now() + 60_000),
  };
  const db = {
    transaction: async callback => callback({ query: async (sql, params) => {
      if (sql.includes('FROM chat_service_policies')) return db.query(sql, params);
      writes.push({ sql, params });
      return { rows: [row] };
    } }),
    one: async () => row,
    query: async (_sql, [serviceKey]) => ({ rows: serviceKey === row.service_key ? [{ enabled: true }] : [] }),
  };
  const sessions = new SessionService(db, new PolicyService(db));
  const exchanged = await sessions.exchange({
    accountId: row.account_id, loginId: null, name: row.name,
    serviceKey: row.service_key, permission: 'visitor', expiresAt: Date.now() + 60_000,
  });
  assert.equal(writes[0].params[1], null);
  assert.equal(writes[1].params[4], null);
  assert.deepEqual(exchanged.session.account, { id: row.account_id, loginId: null, name: row.name });
  assert.deepEqual((await sessions.requireToken(exchanged.token)).account, exchanged.session.account);
});
