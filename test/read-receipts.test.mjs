import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { historyPage, newerReceipt } from '../public/chat/model.js';
import { MessagesService } from '../dist/messages/messages.service.js';

const peer = { id: 'peer', name: 'Peer', loginId: null };
const messages = ['first', 'second', 'third', 'fourth'].map((id, index) => ({
  id, body: id, sequence: String(9007199254740992n + BigInt(index)),
  senderAccountId: 'self', recipientAccountId: peer.id, createdAt: '2026-12-30T01:00:00Z',
}));
const [first, second, third, fourth] = messages.map(({ id, sequence }) => ({ messageId: id, sequence }));

test('the newest receipt survives out-of-order events and multi-page history backfill', async () => {
  assert.deepEqual(newerReceipt(first, second), second);
  for (const stale of [undefined, null, first, { ...third, sequence: 'invalid' }, { ...first, sequence: second.sequence }]) {
    assert.equal(newerReceipt(second, stale), second);
  }
  for (const markers of [[third, first], [first, third]]) {
    const pages = [
      { messages: [messages[3]], nextCursor: 'next', peerRead: markers[0] },
      { messages: [messages[2]], nextCursor: null, peerRead: markers[1] },
    ];
    const page = await historyPage(async () => pages.shift(), peer.id, { anchor: 'third' });
    assert.deepEqual(page.peerRead, third);
  }
});

test('read acknowledgments and live events use the durable marker even for a stale retry', async () => {
  const reads = [undefined, { exists: true }, {
    last_read_sequence: third.sequence, last_read_message_id: third.messageId, read_at: messages[2].createdAt,
  }];
  const sent = [];
  const service = new MessagesService(
    { one: async () => reads.shift() },
    { assertFriends: async () => {} },
    { publishToAccounts: async (...args) => sent.push(args) },
  );
  const response = await service.markRead(peer.id, 'self', first.messageId);
  assert.deepEqual(response, {
    accountId: peer.id, peerAccountId: 'self', ...third, readAt: '2026-12-30T01:00:00.000Z',
  });
  assert.deepEqual(sent, [[['self'], 'conversation.read', response, { kind: 'relationship', actorAccountId: peer.id }]]);
});

test('an empty authorized page can still carry a receipt; an absent authorized peer is forbidden', async () => {
  const queries = [
    [{ peer_account_id: peer.id, name: peer.name, login_id: null, unread_count: '0', peer_read: second }],
    [{ id: null, peer_read: second }],
    [{ id: null, peer_read: null }],
    [],
  ];
  const service = new MessagesService({ query: async () => ({ rows: queries.shift() }) }, {}, {});
  assert.deepEqual((await service.conversations('self'))[0].peerRead, second);
  const cursor = Buffer.from(JSON.stringify({ sequence: '1' })).toString('base64url');
  assert.deepEqual(await service.history('self', peer.id, 2, cursor),
    { messages: [], nextCursor: null, peerRead: second });
  assert.deepEqual(await service.history('self', 'empty', 2), { messages: [], nextCursor: null });
  await assert.rejects(service.history('self', 'blocked', 2), error => error.getStatus() === 403);
});

test('the sender sees the marker after opening, reconnecting, and receiving a newer SSE before an older response', async t => {
  // Only the elements used to render the conversation are needed. Keep the
  // document hidden so this sender-side test cannot schedule its own reads.
  const elements = new Map();
  const node = () => ({
    value: '', children: [], dataset: {}, classList: { add() {}, remove() {} },
    scrollTop: 0, scrollHeight: 100, addEventListener() {}, setAttribute() {}, contains: () => false,
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
  });
  function element(id) {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  }
  const globals = {
    document: { ...node(), hidden: true, createElement: node, createElementNS: node, getElementById: element },
    window: node(), ResizeObserver: class { observe() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }), getComputedStyle: () => ({ lineHeight: '20px' }),
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = globalThis[key];
    t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
    globalThis[key] = value;
  }
  const { setupMessages } = await import('../public/chat/messages.js');
  const row = { peer, latestMessage: messages.at(-1), unreadCount: 0, peerRead: first };
  const state = {
    account: { id: 'self' }, conversations: [row], friends: [peer], presence: new Map(), view: 'chats', loaded: true,
  };
  const pending = [];
  const chat = setupMessages(state, () => new Promise(resolve => pending.push(resolve)), {});
  async function respond(peerRead) {
    pending.shift()({ messages: [...messages].reverse(), nextCursor: null, peerRead });
    await settle();
  }
  function marked() {
    return element('messages').children
      .filter(item => item.children.at(-1)?.children?.includes('읽음'))
      .map(item => item.children.at(-2).children[0]);
  }
  chat.reconcile(true);
  await respond();
  assert.deepEqual(marked(), ['first']);
  state.conversations = [{ ...row, peerRead: second }];
  chat.reconcile(true);
  assert.deepEqual(marked(), ['second']);
  const receipt = { accountId: peer.id, peerAccountId: 'self' };
  chat.receipt({ ...receipt, ...third });
  await respond(first);
  chat.receipt({ ...receipt, ...second });
  chat.receipt({ ...receipt, ...fourth, peerAccountId: 'someone-else' });
  chat.receipt({ ...receipt, ...fourth, accountId: 'someone-else' });
  chat.reconcile(true);
  assert.deepEqual(marked(), ['third']);
  await respond(fourth);
  assert.deepEqual(marked(), ['fourth']);
  chat.forget(peer.id);
  state.conversations = [{ ...row, peerRead: undefined }];
  chat.reconcile(true);
  await respond();
  assert.deepEqual(marked(), []);
});
