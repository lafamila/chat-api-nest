import test from 'node:test';
import assert from 'node:assert/strict';
import { SocialService } from '../dist/social/social.service.js';
import { MessagesService } from '../dist/messages/messages.service.js';

test('friend request lists keep both social-only names and explicit null IDs', async () => {
  const now = new Date();
  const social = new SocialService({ query: async () => ({ rows: [{
    id: 'request-id', requester_account_id: 'social-1', recipient_account_id: 'social-2',
    requester_login_id: null, requester_name: 'First Person',
    recipient_login_id: null, recipient_name: 'Second Person',
    status: 'pending', created_at: now, updated_at: now,
  }] }) }, {}, {});
  const result = await social.listRequests('social-2');
  assert.deepEqual(result.incoming[0].requester, { id: 'social-1', loginId: null, name: 'First Person' });
  assert.deepEqual(result.incoming[0].recipient, { id: 'social-2', loginId: null, name: 'Second Person' });
  assert.deepEqual(result.outgoing, []);
});

test('profile, lookup, friends and blocks preserve social-only public identities', async () => {
  const row = { account_id: 'social', login_id: null, name: 'Social Person', created_at: new Date() };
  const social = new SocialService({
    query: async () => ({ rows: [row] }), one: async () => row,
  }, {}, { importExact: async () => {} });
  const account = { id: 'social', loginId: null, name: 'Social Person' };
  assert.deepEqual(await social.profile('social'), account);
  assert.deepEqual(await social.updateProfile('social', row.name), account);
  assert.deepEqual(await social.lookup('requester', { name: row.name }), [account]);
  assert.deepEqual(await social.listFriends('requester'), [account]);
  assert.deepEqual(await social.listBlocks('requester'), [{ ...account, createdAt: row.created_at.toISOString() }]);
});

test('conversation peers retain their name when loginId is null', async () => {
  const messages = new MessagesService({ query: async () => ({ rows: [{
    peer_account_id: 'social', login_id: null, name: 'Social Person', message_id: null, unread_count: '0',
  }] }) }, {}, {});
  assert.deepEqual(await messages.conversations('requester'), [{
    peer: { id: 'social', loginId: null, name: 'Social Person' }, latestMessage: null, unreadCount: 0,
  }]);
});
