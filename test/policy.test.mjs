import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { parseCatalog, verifyServiceEvent } from '../dist/policy/catalog.js';
import { parsePolicyEdit } from '../dist/policy/policy.service.js';

const status = code => error => error.getStatus() === code;

test('an edit must supply exactly five booleans and a positive integer revision', () => {
  const values = { enabled: true, friends: true, messages: true, presence: true, extensions: true };
  const edit = { ...values, revision: 2 };
  for (const invalid of [null, [], {}, { ...values }, { ...edit, revision: 0 }, { ...edit, revision: 1.5 },
    { ...edit, friends: 1 }, { ...edit, messages: 'false' }, { ...edit, serviceKey: 'other' }]) {
    assert.throws(() => parsePolicyEdit(invalid), status(400));
  }
  assert.deepEqual(parsePolicyEdit({ ...edit, messages: false }), {
    revision: 2, flags: { ...values, messages: false },
  });
  assert.deepEqual(parsePolicyEdit({ ...edit, presence: false }).flags,
    { ...values, presence: false, extensions: false });
  assert.deepEqual(parsePolicyEdit({ ...edit, friends: false }).flags,
    { enabled: true, friends: false, messages: false, presence: false, extensions: false });
  assert.deepEqual(parsePolicyEdit({ ...edit, enabled: false }).flags,
    { enabled: false, friends: false, messages: false, presence: false, extensions: false });
});

test('catalog rejects duplicate identities, malformed records and snapshots missing Chat', () => {
  const chat = { id: randomUUID(), serviceKey: 'chat', name: 'Chat', category: 'communication', status: 'active' };
  const game = { ...chat, id: randomUUID(), serviceKey: 'game', name: 'Game', category: 'game' };
  for (const services of [null, [], [game], [chat, { ...game, id: chat.id.toUpperCase() }],
    [chat, { ...game, serviceKey: 'chat' }], [chat, { ...game, id: 'invalid' }],
    [chat, { ...game, status: 'unknown' }], [chat, { ...game, serviceKey: ' game' }]]) {
    assert.throws(() => parseCatalog({ services }), status(503));
  }
  const supplied = { ...game, id: game.id.toUpperCase(), enabled: true, revision: 99 };
  assert.deepEqual(parseCatalog({ services: [chat, supplied] }), [chat, game]);
});

test('catalog webhook binds the original body, event ID, timestamp and Chat destination', t => {
  const old = process.env.CHAT_SERVICE_WEBHOOK_SECRET;
  t.after(() => {
    if (old === undefined) delete process.env.CHAT_SERVICE_WEBHOOK_SECRET;
    else process.env.CHAT_SERVICE_WEBHOOK_SECRET = old;
  });
  const key = randomBytes(32).toString('hex');
  process.env.CHAT_SERVICE_WEBHOOK_SECRET = key;
  const now = Math.floor(Date.now() / 1000);
  const event = { id: randomUUID(), type: 'service.created', serviceKey: 'chat', occurredAt: new Date().toISOString(),
    data: { serviceId: randomUUID(), serviceKey: 'game', status: 'active' } };
  function verify(value, { id = value.id, time = String(now), raw } = {}) {
    const body = Buffer.from(JSON.stringify(value));
    const signature = createHmac('sha256', key).update(time + '.').update(body).digest('hex');
    return verifyServiceEvent(raw ?? body, value, id, time, 'v1=' + signature);
  }
  assert.deepEqual(verify(event), event);
  for (const input of [{ id: randomUUID() }, { time: String(now - 600) }, { time: String(now + 600) },
    { raw: Buffer.from(JSON.stringify(event, null, 2)) }]) {
    assert.throws(() => verify(event, input), status(401));
  }
  for (const changes of [{ type: 'permission.updated' }, { serviceKey: 'game' }, { extra: 'x'.repeat(16_384) },
    { data: null }, { occurredAt: 'no-date' }, { type: 'service.disabled' }, { type: 'service.archived' },
    { data: { ...event.data, serviceId: 'unknown' } }]) {
    assert.throws(() => verify({ ...event, ...changes }), status(401));
  }
  delete process.env.CHAT_SERVICE_WEBHOOK_SECRET;
  assert.throws(() => verify(event), status(401));
});
