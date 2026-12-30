import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const numericDefaults = {
  REDIS_COMMAND_TIMEOUT_MS: 1500,
  REDIS_CONNECT_TIMEOUT_MS: 3000,
  AUTH_HTTP_TIMEOUT_MS: 5000,
  CHAT_SESSION_TTL_SECONDS: 900,
  PRESENCE_TTL_SECONDS: 75,
  PRESENCE_HEARTBEAT_SECONDS: 25,
  PRESENCE_REAPER_BUDGET_MS: 2000,
  CHAT_DEFAULT_PAGE_LIMIT: 30,
  CHAT_MAX_PAGE_LIMIT: 100,
  CHAT_RATE_LIMIT_PER_MINUTE: 120,
  CHAT_EXCHANGE_RATE_LIMIT_PER_MINUTE: 20,
};

function isPlaceholder(value) {
  const candidate = value.trim();
  return !candidate || /^<[^<>]+>$|\$\{/.test(candidate)
    || /^(?:postgres|root|admin|superuser|password\d*|secret|default|none|null|undefined|123456\d*|qwerty|abc123|x{3,}|sample|example|test|(?:sample|example|test)[-_](?:user|role|password|key|secret|id))$/i.test(candidate)
    || /^(?:placeholder|changeme|change[-_ ]?me|change[-_ ]this|replace(?:[-_ ]me)?|your)(?:[-_ ].*)?$/i.test(candidate);
}

function parseUrl(value, protocols) {
  try {
    if (!value || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
    const url = new URL(value);
    return protocols.includes(url.protocol) && url.hostname ? url : null;
  } catch {
    return null;
  }
}

function hostname(url) {
  try {
    // PostgreSQL/Redis URLs do not canonicalize alternate IPv4 spellings themselves.
    return new URL(`http://${url.hostname}`).hostname.toLowerCase()
      .replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  } catch {
    return '';
  }
}

function ipv4Parts(host) {
  if (isIP(host) === 4) return host.split('.').map(Number);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(host);
  if (!mapped) return null;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >>> 8, high & 255, low >>> 8, low & 255];
}

function dockerHost(url) {
  const host = hostname(url);
  const ipv4 = ipv4Parts(host);
  return Boolean(host)
    && (isIP(host) !== 0 || (host.length <= 253 && host.split('.')
      .every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label))))
    && host !== 'localhost' && !host.endsWith('.localhost')
    && host !== 'localhost.localdomain' && !host.endsWith('.localhost.localdomain')
    && host !== '::' && host !== '::1'
    && !/\.(?:invalid|test|example)$/.test(host)
    && !/^(?:.*\.)?example\.(?:com|net|org)$/.test(host)
    && (ipv4 ? ipv4[0] !== 0 && ipv4[0] !== 127 && ipv4[0] < 224 : true);
}

function internalHost(url) {
  const host = hostname(url);
  const ipv4 = ipv4Parts(host);
  if (ipv4) {
    return ipv4[0] === 10 || (ipv4[0] === 172 && ipv4[1] >= 16 && ipv4[1] <= 31)
      || (ipv4[0] === 192 && ipv4[1] === 168)
      || (ipv4[0] === 169 && ipv4[1] === 254)
      || (ipv4[0] === 100 && ipv4[1] >= 64 && ipv4[1] <= 127);
  }
  if (isIP(host) === 6) return /^(?:f[cd]|fe[89ab])/.test(host);
  return !host.includes('.') || /\.(?:internal|docker|local|lan)$/.test(host);
}

function cleanHttpUrl(url, value) {
  return !url.username && !url.password && !value.includes('?') && !value.includes('#');
}

function decoded(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

/** Return invalid key names only. Never read files, resolve DNS, or connect to services. */
export function validateProductionEnv(input = {}) {
  const errors = new Set();
  const value = (key) => typeof input[key] === 'string' ? input[key].trim() : '';

  for (const [key, expected] of Object.entries({ NODE_ENV: 'production', PORT: '3044', HOST: '0.0.0.0' })) {
    if (input[key] !== expected) errors.add(key);
  }

  const database = parseUrl(value('DATABASE_URL'), ['postgres:', 'postgresql:']);
  if (!database || !dockerHost(database)
    || decoded(database.pathname) !== '/teddy_chat'
    || !/^[a-z_][a-z0-9_-]*$/i.test(decoded(database.username))
    || isPlaceholder(decoded(database.username)) || isPlaceholder(decoded(database.password))
    || /(?:^|[-_])(?:postgres|root|admin|superuser)(?:[-_]|$)/i.test(decoded(database.username))
    || decoded(database.username) === decoded(database.password)
    || database.hash || value('DATABASE_URL').includes('#')
    || [...database.searchParams.keys()].some((key) => key !== 'sslmode')) {
    errors.add('DATABASE_URL');
  }

  const redis = parseUrl(value('REDIS_URL'), ['redis:', 'rediss:']);
  if (!redis || !dockerHost(redis)
    || (redis.pathname !== '' && redis.pathname !== '/' && !/^\/\d+$/.test(redis.pathname))
    || value('REDIS_URL').includes('?') || value('REDIS_URL').includes('#')
    || (redis.username && !redis.password)
    || (redis.username && decoded(redis.username) !== 'default' && isPlaceholder(decoded(redis.username)))
    || (redis.password && isPlaceholder(decoded(redis.password)))) {
    errors.add('REDIS_URL');
  }
  if (!/^chat:prod(?::[a-z0-9_-]+)*$/.test(value('REDIS_PREFIX'))) errors.add('REDIS_PREFIX');

  // No web settings is a supported exchange-only installation. Reject partial setup.
  const web = ['CHAT_PUBLIC_URL', 'CHAT_OIDC_CLIENT_ID', 'CHAT_OIDC_CLIENT_SECRET',
    'CHAT_WEB_ENCRYPTION_KEY', 'CHAT_SERVICE_WEBHOOK_SECRET'].some((key) => value(key));
  const issuerValue = value('AUTH_ISSUER_URL');
  const issuer = parseUrl(issuerValue, ['https:']);
  if (!issuer || !dockerHost(issuer) || internalHost(issuer) || !cleanHttpUrl(issuer, issuerValue)
    || (web && issuer.origin !== issuerValue)) {
    errors.add('AUTH_ISSUER_URL');
  }
  for (const key of ['AUTH_API_BASE_URL', 'AUTH_JWKS_URL']) {
    const endpointValue = value(key);
    const endpoint = parseUrl(endpointValue, ['http:', 'https:']);
    if (!endpoint || !dockerHost(endpoint) || !cleanHttpUrl(endpoint, endpointValue)
      || (endpoint.protocol === 'http:' && !internalHost(endpoint))) {
      errors.add(key);
    }
  }

  const bootstrap = value('AUTH_ALLOWED_SERVICE_KEYS');
  if (bootstrap && bootstrap.split(',').map((key) => key.trim())
    .some((key) => !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(key) || isPlaceholder(key))) {
    errors.add('AUTH_ALLOWED_SERVICE_KEYS');
  }

  if (web) {
    if (input.CHAT_PUBLIC_URL !== 'https://chat.lafamila.xyz') errors.add('CHAT_PUBLIC_URL');
    if (input.CHAT_OIDC_CLIENT_ID !== 'chat-web') errors.add('CHAT_OIDC_CLIENT_ID');
    if (isPlaceholder(value('CHAT_OIDC_CLIENT_SECRET'))) errors.add('CHAT_OIDC_CLIENT_SECRET');
    if (!/^[a-f0-9]{64}$/i.test(value('CHAT_WEB_ENCRYPTION_KEY'))) errors.add('CHAT_WEB_ENCRYPTION_KEY');
    const webhookSecret = value('CHAT_SERVICE_WEBHOOK_SECRET');
    if (webhookSecret.length < 32 || isPlaceholder(webhookSecret)) errors.add('CHAT_SERVICE_WEBHOOK_SECRET');
  }

  const serviceKey = value('AUTH_SERVICE_KEY');
  const keyId = value('AUTH_SERVICE_KEY_ID');
  const secret = value('AUTH_SERVICE_SECRET');
  if ((web || serviceKey || keyId || secret) && serviceKey !== 'chat') errors.add('AUTH_SERVICE_KEY');
  if (!web && Boolean(keyId) !== Boolean(secret)) {
    errors.add('AUTH_SERVICE_KEY_ID');
    errors.add('AUTH_SERVICE_SECRET');
  }
  if ((web || keyId) && (isPlaceholder(keyId) || !/^[a-z0-9._-]+$/i.test(keyId))) errors.add('AUTH_SERVICE_KEY_ID');
  if ((web || secret) && isPlaceholder(secret)) errors.add('AUTH_SERVICE_SECRET');

  const origins = value('CHAT_ALLOWED_ORIGINS');
  if (origins && origins.split(',').some((entry) => {
    const originValue = entry.trim();
    const origin = parseUrl(originValue, ['https:']);
    return !origin || !dockerHost(origin) || !cleanHttpUrl(origin, originValue) || origin.origin !== originValue;
  })) errors.add('CHAT_ALLOWED_ORIGINS');

  const numbers = {};
  for (const [key, fallback] of Object.entries(numericDefaults)) {
    const raw = input[key];
    const number = raw === undefined || raw === '' ? fallback : Number(raw);
    if ((raw !== undefined && typeof raw !== 'string') || !Number.isSafeInteger(number) || number <= 0) {
      errors.add(key);
    } else {
      numbers[key] = number;
    }
  }
  if (numbers.PRESENCE_HEARTBEAT_SECONDS >= numbers.PRESENCE_TTL_SECONDS) {
    errors.add('PRESENCE_HEARTBEAT_SECONDS');
    errors.add('PRESENCE_TTL_SECONDS');
  }
  if (numbers.CHAT_DEFAULT_PAGE_LIMIT > numbers.CHAT_MAX_PAGE_LIMIT) {
    errors.add('CHAT_DEFAULT_PAGE_LIMIT');
    errors.add('CHAT_MAX_PAGE_LIMIT');
  }
  return [...errors];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = validateProductionEnv(process.env);
  if (errors.length > 0) {
    process.stderr.write(`${errors.join('\n')}\n`);
    process.exitCode = 1;
  }
}
