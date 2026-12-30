import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { LOCAL_LOGIN_ID_CLAIM, SERVICE_CLAIM } from '../dist/auth/auth.types.js';
import {
  checkBrowserRequest, cookieValue, csrfToken, digest, openSealed, randomToken, seal,
} from '../dist/web/browser-binding.js';
import { ADMIN_CLAIM, OTP_AGE, OTP_CLAIM, webConfig } from '../dist/web/web-config.js';
import { verifiedIdentity, WebOidcService } from '../dist/web/web-oidc.service.js';

const issuer = 'https://auth.example.test';
const origin = 'https://chat.example.test';
const now = Math.floor(Date.now() / 1000);
const fail = code => error => error.getStatus?.() === code;
const regular = {
  aud: 'service:chat', client_id: 'chat-web', sub: 'account', name: 'Visitor', exp: now + 600, iat: now,
  [LOCAL_LOGIN_ID_CLAIM]: null, [SERVICE_CLAIM]: { key: 'chat', permission: 'superadmin' }, [ADMIN_CLAIM]: false,
};
const admin = { ...regular, [ADMIN_CLAIM]: true, [OTP_CLAIM]: now - 10 };

function settings(t) {
  const original = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  });
  Object.assign(process.env, {
    CHAT_PUBLIC_URL: origin, AUTH_ISSUER_URL: issuer,
    CHAT_WEB_ENCRYPTION_KEY: randomBytes(32).toString('hex'), CHAT_OIDC_CLIENT_ID: 'chat-web',
    CHAT_OIDC_CLIENT_SECRET: randomToken(), NODE_ENV: 'production',
  });
}

test('production uses exact origins and a separate 32-byte key; exchange-only mode does not initialize web login', t => {
  settings(t);
  assert.equal(webConfig().redirect, origin + '/auth/callback');
  assert.equal(webConfig().secure, true);
  for (const value of ['http://localhost:3044', 'http://chat.test', origin + '/path', origin + '?extra=1', 'https://user@chat.test']) {
    process.env.CHAT_PUBLIC_URL = value;
    assert.throws(webConfig);
  }
  process.env.CHAT_PUBLIC_URL = origin;
  process.env.CHAT_WEB_ENCRYPTION_KEY = 'too-short';
  assert.throws(webConfig);
  delete process.env.CHAT_PUBLIC_URL;
  assert.equal(webConfig(), undefined);
});

test('service roles are not global authority; OTP window is strictly below 900 seconds', () => {
  assert.equal(verifiedIdentity(regular, now).admin, false);
  assert.equal(verifiedIdentity(admin, now).admin, true);
  assert.equal(verifiedIdentity({ ...admin, [OTP_CLAIM]: now - 899 }, now).identity.expiresAt, (now + 1) * 1000);
  assert.equal(OTP_AGE, 900);
  for (const proof of [undefined, null, now + 1, now - 900, now - 9000, now - 0.5, String(now)]) {
    assert.throws(() => verifiedIdentity({ ...admin, [OTP_CLAIM]: proof, auth_time: now }, now), fail(401));
  }
  for (const claims of [{ [ADMIN_CLAIM]: undefined }, { [ADMIN_CLAIM]: 'true' }, { [SERVICE_CLAIM]: { key: 'todo' } },
    { aud: 'service:todo' }, { exp: now }, { sub: '' }, { [LOCAL_LOGIN_ID_CLAIM]: undefined }]) {
    assert.throws(() => verifiedIdentity({ ...regular, ...claims }, now), fail(401));
  }
});

test('cookie parsing rejects duplicate or malformed values and mutations require same-origin session-bound CSRF', () => {
  const value = randomToken();
  const key = randomBytes(32);
  const token = csrfToken(key, value);
  const cookie = '__Host-chat_session=' + value;
  const read = text => cookieValue({ headers: { cookie: text } }, '__Host-chat_session');
  assert.equal(read('foo=1; ' + cookie), value);
  assert.equal(read(cookie + '; ' + cookie), undefined);
  assert.equal(read(cookie + '%0a'), undefined);
  const headers = { origin, 'sec-fetch-site': 'same-origin', 'x-csrf-token': token };
  const check = (values, method = 'PATCH') => checkBrowserRequest({ method, get: name => values[name] }, origin, token);
  check(headers);
  checkBrowserRequest({ method: 'GET', get: () => undefined }, origin, token, true);
  assert.throws(() => check({}, 'GET'), fail(403));
  check(headers, 'GET');
  for (const changes of [{ origin: undefined }, { origin: issuer }, { 'sec-fetch-site': 'cross-site' },
    { 'x-csrf-token': null }]) {
    assert.throws(() => check({ ...headers, ...changes }), fail(403));
  }
  assert.throws(() => check({ origin: issuer }, 'GET'), fail(403));
  for (const method of ['GET', 'PATCH', 'DELETE']) {
    assert.throws(() => check({ ...headers, 'x-csrf-token': csrfToken(key, randomToken()) }, method), fail(401));
  }
});

test('server token envelopes cannot be transferred to another cookie or altered', () => {
  const key = randomBytes(32);
  const payload = { refresh: randomToken(), access: randomToken() };
  const box = seal(key, 'cookie:session', payload);
  assert.ok(!box.includes(payload.refresh));
  assert.deepEqual(openSealed(key, 'cookie:session', box), payload);
  assert.throws(() => openSealed(key, 'cookie:other', box), fail(401));
  const bytes = Buffer.from(box, 'base64url');
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => openSealed(key, 'cookie:session', bytes.toString('base64url')), fail(401));
});

test('login state is single-use and browser-bound; concurrent logins have separate PKCE and nonce challenges', async t => {
  settings(t);
  const records = new Map();
  const oidc = new WebOidcService({
    key: name => 'isolated:' + name,
    commandArgs([command, key, data, expiry, ttl]) {
      if (command === 'SET') {
        assert.equal(expiry, 'EX');
        assert.equal(ttl, '300');
        return records.set(key, data);
      }
      assert.equal(command, 'GETDEL');
      const value = records.get(key);
      records.delete(key);
      return value;
    },
  });
  function login() {
    const context = {};
    return oidc.start({
      cookie(name, value, options) {
        assert.ok(name.startsWith('__Host-'));
        assert.ok(options.secure && options.httpOnly && options.sameSite === 'lax');
        context.cookie = name + '=' + value;
      },
      redirect(code, address) {
        assert.equal(code, 302);
        const target = new URL(address);
        assert.equal(target.origin, issuer);
        const params = target.searchParams;
        assert.equal(params.get('code_challenge_method'), 'S256');
        assert.equal(params.get('redirect_uri'), origin + '/auth/callback');
        assert.ok(!params.has('client_secret'));
        return { ...context, state: params.get('state'), nonce: params.get('nonce'), challenge: params.get('code_challenge') };
      },
    }, false);
  }
  const a = await login();
  const b = await login();
  assert.notEqual(a.nonce, b.nonce);
  assert.notEqual(a.cookie.split('=')[0], b.cookie.split('=')[0]);
  assert.notEqual(a.challenge, b.challenge);
  oidc.grant = (params, nonce) => {
    assert.equal(digest(params.code_verifier), a.challenge);
    assert.equal(nonce, a.nonce);
    return 'ok';
  };
  const finish = (state, cookie, extra) =>
    oidc.callback({ query: { code: 'example', state, ...extra }, headers: { cookie } }, { clearCookie() {} });
  await assert.rejects(finish(a.state, b.cookie), fail(401));
  await assert.rejects(finish(a.state, a.cookie.split('=')[0] + '=' + randomToken()), fail(401));
  assert.equal(await finish(a.state, a.cookie + '; ' + b.cookie), 'ok');
  await assert.rejects(finish(a.state, a.cookie), fail(401));
  await assert.rejects(finish(b.state, b.cookie, { error: 'denied' }), fail(401));
  assert.equal(records.size, 0);
});

test('signed grants require the same client, issuer, subject and initial nonce, even with valid signatures', async t => {
  settings(t);
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const oidc = new WebOidcService({});
  oidc.jwks = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const baseId = { sub: 'account', aud: 'chat-web', nonce: 'test', iat: now, exp: now + 600 };
  const sign = claims => new SignJWT({ iss: issuer, ...claims }).setProtectedHeader({ alg: 'RS256' }).sign(privateKey);
  async function attempt(id = {}, access = {}) {
    oidc.call = async () => ({
      id_token: await sign({ ...baseId, ...id }),
      access_token: await sign({ ...regular, ...access }), refresh_token: randomToken(),
    });
    return oidc.grant({}, 'test');
  }
  assert.equal((await attempt()).identity.accountId, 'account');
  for (const id of [{ sub: 'different' }, { nonce: 'different' }, { azp: 'different' }, { aud: 'different' },
    { iss: 'https://wrong.test' }, { iat: now + 600 }]) {
    await assert.rejects(attempt(id), fail(401));
  }
  for (const access of [{ client_id: 'different' }, { client_id: undefined }, { iss: 'https://wrong.test' },
    { aud: 'service:todo' }, { sub: 'different' }, { exp: now - 1 }]) {
    await assert.rejects(attempt({}, access), fail(401));
  }
});

test('rotation cannot upgrade authority or slide OTP, and live administrator checks fail closed', async t => {
  settings(t);
  const oidc = new WebOidcService({});
  const current = { ...verifiedIdentity(admin, now), access: randomToken(), refresh: randomToken() };
  const revoked = [];
  oidc.revoke = token => revoked.push(token);
  oidc.grant = () => ({ ...current, refresh: 'rotated' });
  assert.equal((await oidc.refresh(current)).otpAt, current.otpAt);
  for (const changes of [{ admin: false }, { otpAt: now }, { identity: { accountId: 'other' } }]) {
    oidc.grant = () => ({ ...current, ...changes, refresh: 'unexpected' });
    await assert.rejects(oidc.refresh(current), fail(401));
  }
  assert.deepEqual(revoked, ['unexpected', 'unexpected', 'unexpected']);
  oidc.call = async () => admin;
  await oidc.confirmAdmin(current);
  for (const changes of [{ sub: 'other' }, { [ADMIN_CLAIM]: false }, { [OTP_CLAIM]: now }]) {
    oidc.call = async () => ({ ...admin, ...changes });
    await assert.rejects(oidc.confirmAdmin(current), fail(401));
  }
});
