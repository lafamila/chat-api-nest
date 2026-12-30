import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

import { validateProductionEnv } from '../scripts/validate-production-env.mjs';

const validatorPath = fileURLToPath(new URL('../scripts/validate-production-env.mjs', import.meta.url));
const numericSettings = [
  'REDIS_COMMAND_TIMEOUT_MS', 'REDIS_CONNECT_TIMEOUT_MS', 'AUTH_HTTP_TIMEOUT_MS',
  'CHAT_SESSION_TTL_SECONDS', 'PRESENCE_TTL_SECONDS', 'PRESENCE_HEARTBEAT_SECONDS',
  'PRESENCE_REAPER_BUDGET_MS', 'CHAT_DEFAULT_PAGE_LIMIT', 'CHAT_MAX_PAGE_LIMIT',
  'CHAT_RATE_LIMIT_PER_MINUTE', 'CHAT_EXCHANGE_RATE_LIMIT_PER_MINUTE',
];

function production(overrides = {}) {
  return {
    NODE_ENV: 'production', PORT: '3044', HOST: '0.0.0.0',
    DATABASE_URL: 'postgres://chat_app:8a4bc58f432d49bcaf403f6fe623ba83@teddy-postgres:5432/teddy_chat',
    REDIS_URL: 'redis://teddy-redis:6379/0', REDIS_PREFIX: 'chat:prod',
    AUTH_ISSUER_URL: 'https://auth.lafamila.xyz',
    AUTH_API_BASE_URL: 'https://auth.lafamila.xyz',
    AUTH_JWKS_URL: 'http://auth-api-nest:3032/oauth/jwks',
    AUTH_SERVICE_KEY: 'chat', AUTH_SERVICE_KEY_ID: '', AUTH_SERVICE_SECRET: '',
    CHAT_ALLOWED_ORIGINS: '', ...overrides,
  };
}

function webProduction(overrides = {}) {
  return production({
    AUTH_SERVICE_KEY_ID: 'directory-fixture', AUTH_SERVICE_SECRET: 'a'.repeat(32),
    CHAT_PUBLIC_URL: 'https://chat.lafamila.xyz', CHAT_OIDC_CLIENT_ID: 'chat-web',
    CHAT_OIDC_CLIENT_SECRET: 'b'.repeat(32), CHAT_WEB_ENCRYPTION_KEY: 'aB12'.repeat(16),
    CHAT_SERVICE_WEBHOOK_SECRET: 'c'.repeat(32), ...overrides,
  });
}

function onlyError(key, invalidValue) {
  assert.deepEqual(validateProductionEnv(production({ [key]: invalidValue })), [key]);
}

test('exchange-only deployments need neither web settings nor a bootstrap list or directory', () => {
  assert.deepEqual(validateProductionEnv(production()), []);
  assert.deepEqual(validateProductionEnv(production({ AUTH_SERVICE_KEY: '' })), []);
  assert.deepEqual(validateProductionEnv(production({
    CHAT_PUBLIC_URL: '', CHAT_OIDC_CLIENT_ID: '', CHAT_OIDC_CLIENT_SECRET: '',
    CHAT_WEB_ENCRYPTION_KEY: '', CHAT_SERVICE_WEBHOOK_SECRET: '',
  })), []);
});

test('validation is pure and preserves the issuer string exactly', () => {
  const input = Object.freeze(production({ AUTH_ISSUER_URL: 'https://auth.lafamila.xyz/tenant/' }));
  assert.deepEqual(validateProductionEnv(input), []);
  assert.equal(input.AUTH_ISSUER_URL, 'https://auth.lafamila.xyz/tenant/');
  assert.deepEqual(validateProductionEnv(input), []);
});

test('effective container mode, port, and bind address must be production defaults', () => {
  for (const [key, values] of Object.entries({
    NODE_ENV: ['', 'development', ' production', undefined],
    PORT: ['', '3000', '3044 ', '0', undefined],
    HOST: ['', '127.0.0.1', 'localhost', '0.0.0.0 ', undefined],
  })) for (const value of values) onlyError(key, value);
});

test('PostgreSQL requires a dedicated DB, service role, and non-sample password', () => {
  const prefix = 'postgres://chat_app:8a4bc58f432d49bcaf403f6fe623ba83@teddy-postgres:5432/';
  for (const database of ['', 'postgres', 'auth', 'teddy_chat/', 'teddy_chat/other']) {
    onlyError('DATABASE_URL', `${prefix}${database}`);
  }
  for (const user of ['postgres', 'root', 'admin', 'sample', 'chat_admin', 'test-user', 'REPLACE_WITH_ROLE']) {
    onlyError('DATABASE_URL', `postgres://${user}:8a4bc58f432d49bcaf403f6fe623ba83@teddy-postgres/teddy_chat`);
  }
  for (const password of ['', 'postgres', 'root', 'admin', 'password', 'sample', 'changeme',
    'change-me', 'example-password', 'REPLACE_WITH_CHAT_DB_PASSWORD', 'chat_app', '%ZZ']) {
    onlyError('DATABASE_URL', `postgres://chat_app:${password}@teddy-postgres/teddy_chat`);
  }
  for (const url of ['', 'not-a-url', 'mysql://chat_app:pw@teddy-postgres/teddy_chat',
    'postgres://teddy-postgres/teddy_chat', `${prefix}teddy_chat#fragment`,
    `${prefix}teddy_chat?host=localhost`, `${prefix}teddy_chat?dbname=auth`,
    `${prefix}teddy_chat?user=postgres`, `${prefix}teddy_chat?options=-csearch_path=other`]) {
    onlyError('DATABASE_URL', url);
  }
  assert.deepEqual(validateProductionEnv(production({
    DATABASE_URL: `${prefix.replace('postgres:', 'postgresql:')}teddy_chat?sslmode=require`,
  })), []);
});

test('database, Redis, and auth endpoints reject container loopback and unspecified hosts', () => {
  const hosts = ['localhost', 'localhost.', 'sub.localhost', 'localhost.localdomain',
    '127.0.0.1', '127.0.0.2', '127.1', '2130706433', '0x7f000001', '0177.0.0.1',
    '0.0.0.0', '[::]', '[::1]', '[0:0:0:0:0:0:0:1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]'];
  for (const host of hosts) {
    onlyError('DATABASE_URL', `postgres://chat_app:8a4bc58f432d49bcaf403f6fe623ba83@${host}/teddy_chat`);
    onlyError('REDIS_URL', `redis://${host}/0`);
    onlyError('AUTH_API_BASE_URL', `https://${host}`);
    onlyError('AUTH_JWKS_URL', `https://${host}/oauth/jwks`);
    onlyError('AUTH_ISSUER_URL', `https://${host}`);
  }
});

test('properly URL-encoded real DB passphrases can contain spaces, angles, and punctuation', () => {
  for (const password of ['River Birch 84 has long branches!', 'River<Birch>84 with spaces',
    'R7!@#$%^&*()_+-=[]{};:,.?/\\|']) {
    const url = `postgres://chat_app:${encodeURIComponent(password)}@teddy-postgres:5432/teddy_chat`;
    assert.deepEqual(validateProductionEnv(production({ DATABASE_URL: url })), []);
  }
});

test('Redis supports shared unauthenticated root infra or real optional auth', () => {
  for (const url of ['redis://teddy-redis:6379', 'rediss://teddy-redis:6379/0',
    'redis://:31edb0ee34044db48621fd16a8a332b5@teddy-redis:6379/1',
    'rediss://default:31edb0ee34044db48621fd16a8a332b5@teddy-redis:6379/0']) {
    assert.deepEqual(validateProductionEnv(production({ REDIS_URL: url })), []);
  }
  for (const url of ['', 'http://teddy-redis', 'redis://default@teddy-redis/0',
    'redis://:password@teddy-redis/0', 'redis://:REPLACE_WITH_SECRET@teddy-redis/0',
    'redis://teddy-redis/not-a-db', 'redis://teddy-redis/0?password=secret', 'redis://teddy-redis/0#x']) {
    onlyError('REDIS_URL', url);
  }
});

test('Redis prefix isolates production from the default and development namespace', () => {
  for (const prefix of ['', 'chat', 'chat:dev', 'auth', 'prod', 'chat:production', 'chat:prod:*']) {
    onlyError('REDIS_PREFIX', prefix);
  }
  assert.deepEqual(validateProductionEnv(production({ REDIS_PREFIX: 'chat:prod:primary' })), []);
});

test('issuer stays public HTTPS and never becomes an internal transport address', () => {
  for (const url of ['', 'http://auth.lafamila.xyz', 'https://auth-api-nest:3032',
    'https://auth.internal', 'https://192.168.1.2', 'https://10.0.0.2', 'https://172.16.0.2',
    'https://[fd00::2]', 'https://auth.example.com', 'https://auth.invalid',
    'https://user:pw@auth.lafamila.xyz', 'https://auth.lafamila.xyz?tenant=chat',
    'https://auth.lafamila.xyz#fragment', 'https://auth.lafamila.xyz?', 'https://auth.lafamila.xyz#']) {
    onlyError('AUTH_ISSUER_URL', url);
  }
});

test('auth transport can use trusted private Docker HTTP or HTTPS, without URL credentials or suffixes', () => {
  for (const key of ['AUTH_API_BASE_URL', 'AUTH_JWKS_URL']) {
    for (const url of ['http://auth-api-nest:3032/oauth/jwks', 'http://10.20.0.2:3032/oauth/jwks',
      'http://auth.internal:3032/oauth/jwks', 'https://auth.lafamila.xyz/oauth/jwks']) {
      assert.deepEqual(validateProductionEnv(production({ [key]: url })), []);
    }
    for (const url of ['', 'ftp://auth-api-nest/oauth/jwks', 'http://auth.lafamila.xyz/oauth/jwks',
      'https://user:pw@auth.lafamila.xyz/oauth/jwks', 'http://auth-api-nest:3032/oauth/jwks?q=x',
      'http://auth-api-nest:3032/oauth/jwks#fragment', 'http://auth-api-nest:3032/oauth/jwks?',
      'http://auth-api-nest:3032/oauth/jwks#', 'https://auth.lafamila.xyz\\@localhost']) {
      onlyError(key, url);
    }
  }
});

test('optional legacy bootstrap accepts only concrete service keys when configured', () => {
  assert.deepEqual(validateProductionEnv(production({ AUTH_ALLOWED_SERVICE_KEYS: '' })), []);
  for (const value of ['*', 'game-platform,*', 'service:game-platform', 'game platform',
    'GAME-PLATFORM', 'game-platform,,todo', 'game-platform,', 'sample', 'your-service']) {
    onlyError('AUTH_ALLOWED_SERVICE_KEYS', value);
  }
  assert.deepEqual(validateProductionEnv(production({ AUTH_ALLOWED_SERVICE_KEYS: 'game-platform, body-lab' })), []);
  assert.deepEqual(validateProductionEnv(webProduction({ AUTH_ALLOWED_SERVICE_KEYS: 'afterroom,puff-rush' })), []);
});

test('optional directory credentials must be a complete non-sample pair for chat', () => {
  const credentials = { AUTH_SERVICE_KEY_ID: 'issued-key-7b34e948', AUTH_SERVICE_SECRET: '73dd54bb14b648939766e3d902e3c54b' };
  assert.deepEqual(validateProductionEnv(production(credentials)), []);
  for (const key of ['AUTH_SERVICE_KEY_ID', 'AUTH_SERVICE_SECRET']) {
    assert.deepEqual(validateProductionEnv(production({ [key]: credentials[key] })),
      ['AUTH_SERVICE_KEY_ID', 'AUTH_SERVICE_SECRET']);
    for (const value of ['sample', 'test-key', 'replace-me', 'REPLACE_WITH_ISSUED_VALUE', '<issued-value>']) {
      assert.deepEqual(validateProductionEnv(production({ ...credentials, [key]: value })), [key]);
    }
  }
  for (const key of ['', 'todo', 'sample']) {
    assert.deepEqual(validateProductionEnv(production({ ...credentials, AUTH_SERVICE_KEY: key })), ['AUTH_SERVICE_KEY']);
  }
  onlyError('AUTH_SERVICE_KEY', 'todo');
});

test('web requires the exact production origin, OIDC client, encryption, webhook and directory', () => {
  assert.deepEqual(validateProductionEnv(webProduction()), []);
  for (const [key, values] of Object.entries({
    CHAT_PUBLIC_URL: ['http://localhost:3044', 'http://chat.lafamila.xyz', 'https://other.lafamila.xyz',
      'https://chat.lafamila.xyz/', 'https://chat.lafamila.xyz:443', 'https://chat.lafamila.xyz/auth/callback',
      'https://chat.lafamila.xyz?x=1', 'https://user@chat.lafamila.xyz', 'https://chat.lafamila.xyz#x'],
    CHAT_OIDC_CLIENT_ID: ['chat', 'other-web'],
    CHAT_OIDC_CLIENT_SECRET: ['<issued>', 'REPLACE_WITH_CLIENT_SECRET', 'sample'],
    CHAT_WEB_ENCRYPTION_KEY: ['0'.repeat(63), '1'.repeat(65), 'z'.repeat(64)],
    CHAT_SERVICE_WEBHOOK_SECRET: ['a'.repeat(31), 'REPLACE_WITH_ISSUED_WEBHOOK_SECRET'],
    AUTH_ISSUER_URL: ['https://auth.lafamila.xyz/', 'https://auth.lafamila.xyz/tenant'],
    AUTH_SERVICE_KEY: ['other'], AUTH_SERVICE_KEY_ID: ['<issued>'], AUTH_SERVICE_SECRET: ['changeme'],
  })) {
    for (const value of [undefined, '', ...values]) {
      assert.deepEqual(validateProductionEnv(webProduction({ [key]: value })), [key]);
    }
  }
});

test('partial web settings cannot silently downgrade to exchange-only mode', () => {
  const web = webProduction();
  for (const key of ['CHAT_OIDC_CLIENT_ID', 'CHAT_OIDC_CLIENT_SECRET', 'CHAT_WEB_ENCRYPTION_KEY',
    'CHAT_SERVICE_WEBHOOK_SECRET']) {
    assert.ok(validateProductionEnv(production({ [key]: web[key] })).includes('CHAT_PUBLIC_URL'));
  }
  const errors = validateProductionEnv(production({ CHAT_PUBLIC_URL: web.CHAT_PUBLIC_URL }));
  assert.deepEqual(new Set(errors), new Set(['CHAT_OIDC_CLIENT_ID', 'CHAT_OIDC_CLIENT_SECRET',
    'CHAT_WEB_ENCRYPTION_KEY', 'CHAT_SERVICE_WEBHOOK_SECRET', 'AUTH_SERVICE_KEY_ID', 'AUTH_SERVICE_SECRET']));
});

test('production template and approval request match the same web deployment', () => {
  const sample = parseEnv(readFileSync(new URL('../deploy/chat.env.example', import.meta.url), 'utf8'));
  const request = JSON.parse(readFileSync(new URL('../deploy/chat-onboarding.json', import.meta.url), 'utf8'));
  assert.equal(sample.AUTH_ALLOWED_SERVICE_KEYS, undefined);
  assert.equal(sample.CHAT_ALLOWED_ORIGINS, '');
  const fixture = webProduction();
  const missing = ['DATABASE_URL', 'AUTH_SERVICE_KEY_ID', 'AUTH_SERVICE_SECRET',
    'CHAT_OIDC_CLIENT_SECRET', 'CHAT_WEB_ENCRYPTION_KEY', 'CHAT_SERVICE_WEBHOOK_SECRET'];
  assert.deepEqual(new Set(validateProductionEnv(sample)), new Set(missing));
  for (const key of missing) sample[key] = fixture[key];
  assert.deepEqual(validateProductionEnv(sample), []);
  assert.equal(request.serviceKey, 'chat');
  assert.equal(request.category, 'communication');
  assert.deepEqual(request.permissions, []);
  assert.equal(request.requestSecret, undefined);
  assert.deepEqual(request.oidcClients, [{
    clientId: sample.CHAT_OIDC_CLIENT_ID, clientType: 'confidential', requirePkce: true,
    requireSuperadminOtp: true, redirectUris: [sample.CHAT_PUBLIC_URL + '/auth/callback'],
    postLogoutRedirectUris: [sample.CHAT_PUBLIC_URL + '/login'],
    allowedScopes: ['openid', 'profile', 'email', 'service.permission'],
  }]);
  assert.deepEqual(request.serviceCredentials, [{ name: 'chat-directory', scopes: ['account.search', 'service.read'] }]);
  assert.deepEqual(request.permissionWebhook, {
    url: sample.CHAT_PUBLIC_URL + '/api/webhooks/services', signingSecretSource: 'generated',
    eventTypes: ['service.created', 'service.updated', 'service.disabled', 'service.archived'],
  });
});

test('native-only origins can be empty; browser origins are exact HTTPS origins', () => {
  onlyError('CHAT_ALLOWED_ORIGINS', 'https://game.lafamila.xyz, https://lab.lafamila.xyz:443');
  assert.deepEqual(validateProductionEnv(production({
    CHAT_ALLOWED_ORIGINS: 'https://game.lafamila.xyz, https://lab.lafamila.xyz:8443',
  })), []);
  for (const origins of ['*', 'https://*.lafamila.xyz', 'http://game.lafamila.xyz',
    'https://game.lafamila.xyz/', 'https://game.lafamila.xyz/path',
    'https://game.lafamila.xyz?x=1', 'https://game.lafamila.xyz#x',
    'https://user:pw@game.lafamila.xyz', 'https://game.lafamila.xyz,', 'null']) {
    onlyError('CHAT_ALLOWED_ORIGINS', origins);
  }
});

test('all numeric settings use positive safe integers and existing defaults', () => {
  for (const key of numericSettings) {
    for (const value of ['0', '-1', '1.5', 'NaN', 'Infinity', ' ', '9007199254740992', null, 1]) {
      onlyError(key, value);
    }
    assert.deepEqual(validateProductionEnv(production({ [key]: '' })), []);
  }
});

test('heartbeat must be below TTL, and default page size must not exceed its maximum', () => {
  for (const overrides of [{ PRESENCE_HEARTBEAT_SECONDS: '75' }, { PRESENCE_TTL_SECONDS: '20' }]) {
    assert.deepEqual(validateProductionEnv(production(overrides)), ['PRESENCE_HEARTBEAT_SECONDS', 'PRESENCE_TTL_SECONDS']);
  }
  for (const overrides of [{ CHAT_DEFAULT_PAGE_LIMIT: '101' }, { CHAT_MAX_PAGE_LIMIT: '29' }]) {
    assert.deepEqual(validateProductionEnv(production(overrides)), ['CHAT_DEFAULT_PAGE_LIMIT', 'CHAT_MAX_PAGE_LIMIT']);
  }
  assert.deepEqual(validateProductionEnv(production({ CHAT_DEFAULT_PAGE_LIMIT: '100' })), []);
});

test('every reported error is a unique environment key, never an input value or exception', () => {
  const input = production({ DATABASE_URL: 'postgres://private-user:PRIVATE_VALUE@localhost/auth',
    AUTH_SERVICE_KEY_ID: '<PRIVATE_ID>', AUTH_SERVICE_SECRET: '', AUTH_API_BASE_URL: 'PRIVATE_URL' });
  const errors = validateProductionEnv(input);
  assert.equal(errors.length, new Set(errors).size);
  for (const error of errors) assert.match(error, /^[A-Z][A-Z0-9_]+$/);
  assert.doesNotMatch(JSON.stringify(errors), /PRIVATE|localhost|postgres:/);
  assert.ok(errors.includes('DATABASE_URL'));
});

test('CLI succeeds silently for the canonical environment', () => {
  const result = spawnSync(process.execPath, [validatorPath], { env: production(), encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('CLI fails with only key names, even for credential-bearing and malformed input', () => {
  const result = spawnSync(process.execPath, [validatorPath], {
    env: production({ DATABASE_URL: 'postgres://private-user:DO_NOT_PRINT@localhost/auth',
      AUTH_API_BASE_URL: 'https://user:DO_NOT_PRINT@auth.lafamila.xyz' }), encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'DATABASE_URL\nAUTH_API_BASE_URL\n');
});

test('CLI reports web errors without printing secret material', () => {
  const result = spawnSync(process.execPath, [validatorPath], {
    env: webProduction({ CHAT_WEB_ENCRYPTION_KEY: 'DO_NOT_PRINT', CHAT_SERVICE_WEBHOOK_SECRET: 'PRIVATE' }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(result.stderr.trim().split('\n').sort(), ['CHAT_SERVICE_WEBHOOK_SECRET', 'CHAT_WEB_ENCRYPTION_KEY']);
});

test('importing the validator does not run the CLI or inspect the current environment', () => {
  const url = new URL('../scripts/validate-production-env.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], {
    env: {}, encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});
