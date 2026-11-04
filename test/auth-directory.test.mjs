import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthDirectoryService } from '../dist/auth/auth-directory.service.js';

test('directory requests prohibit credential-bearing redirects and persist only public identity fields', async (t) => {
  const keys = ['AUTH_SERVICE_KEY', 'AUTH_SERVICE_KEY_ID', 'AUTH_SERVICE_SECRET', 'AUTH_API_BASE_URL'];
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const previousFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = previousFetch;
    for (const key of keys) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  });
  Object.assign(process.env, {
    AUTH_SERVICE_KEY: 'chat', AUTH_SERVICE_KEY_ID: 'test-key',
    AUTH_SERVICE_SECRET: 'test-secret', AUTH_API_BASE_URL: 'https://auth.example',
  });
  const persisted = [];
  const directory = new AuthDirectoryService({ query: async (_sql, params) => { persisted.push(params); return { rows: [] }; } });
  globalThis.fetch = async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-auth-service-secret'], 'test-secret');
    assert.equal(url.searchParams.get('exactMatch'), 'loginId');
    return Response.json([
      { id: 'person', loginId: 'Teddy', name: 'Teddy', status: 'active', email: 'private@example.test', isSuperAdmin: true },
      { id: 'disabled', loginId: 'Teddy', name: 'Disabled', status: 'disabled' },
      { id: 'other', loginId: 'teddy-other', name: 'Other', status: 'active' },
    ]);
  };
  await directory.importExact({ loginId: 'teddy' });
  assert.deepEqual(persisted, [['person', 'Teddy', 'Teddy']]);
  globalThis.fetch = async () => new Response('not JSON', { headers: { 'content-type': 'application/json' } });
  await assert.rejects(directory.importExact({ loginId: 'teddy' }), error => error.getStatus() === 502);
});

test('name search imports social-only accounts without inventing an ID from email', async (t) => {
  const keys = ['AUTH_SERVICE_KEY', 'AUTH_SERVICE_KEY_ID', 'AUTH_SERVICE_SECRET', 'AUTH_API_BASE_URL'];
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const previousFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = previousFetch;
    for (const key of keys) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  });
  Object.assign(process.env, {
    AUTH_SERVICE_KEY: 'chat', AUTH_SERVICE_KEY_ID: 'test-key',
    AUTH_SERVICE_SECRET: 'test-secret', AUTH_API_BASE_URL: 'https://auth.example',
  });
  const persisted = [];
  const directory = new AuthDirectoryService({ query: async (_sql, params) => { persisted.push(params); return { rows: [] }; } });
  globalThis.fetch = async () => Response.json([
    { id: 'social-1', loginId: null, name: 'Same Name', email: 'shared@example.test', status: 'active' },
    { id: 'social-2', loginId: null, name: 'same name', email: 'shared@example.test' },
    { id: 'local', loginId: 'local-id', name: 'Same Name', status: 'active' },
    { id: 'disabled', loginId: null, name: 'Same Name', status: 'disabled' },
    { id: 'other', loginId: null, name: 'Other Name' },
    { id: 'missing-id', name: 'Same Name' },
    { id: 'bad-id', loginId: 42, name: 'Same Name' },
    { id: 'empty-id', loginId: '', name: 'Same Name' },
  ]);
  await directory.importExact({ name: 'same name' });
  assert.deepEqual(persisted, [
    ['social-1', null, 'Same Name'], ['social-2', null, 'same name'], ['local', 'local-id', 'Same Name'],
  ]);
  persisted.length = 0;
  await directory.importExact({ loginId: 'shared@example.test' });
  assert.deepEqual(persisted, []);
  await directory.importExact({ loginId: 'LOCAL-ID' });
  assert.deepEqual(persisted, [['local', 'local-id', 'Same Name']]);
});
