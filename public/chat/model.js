export function matches(query, ...values) {
  const needle = query.trim().toLocaleLowerCase();
  return !needle || values.some(value => value?.toLocaleLowerCase().includes(needle));
}

export function peerOf(message, ownId) {
  if (message.senderAccountId === ownId) return message.recipientAccountId;
  if (message.recipientAccountId === ownId) return message.senderAccountId;
  return null;
}

// A snapshot can start before a live event and finish after it. Keep the
// newest preview, but never retain a peer absent from the authorized list.
export function reconcileConversations(rows, current) {
  const known = new Map(current.map(row => [row.peer.id, row]));
  return rows.map(row => {
    const local = known.get(row.peer.id);
    if (BigInt(local?.latestMessage?.sequence || 0) > BigInt(row.latestMessage?.sequence || 0)) {
      return { ...row, latestMessage: local.latestMessage, unreadCount: local.unreadCount };
    }
    return row;
  }).sort((a, b) => (b.latestMessage?.createdAt || '').localeCompare(a.latestMessage?.createdAt || ''));
}

export function mergeMessages(thread, messages, ownId) {
  for (const message of messages) {
    if (peerOf(message, ownId) !== thread.peer.id) continue;
    thread.messages.set(message.id, message);
    if (message.senderAccountId === ownId) thread.pending.delete(message.clientMessageId);
  }
  // PostgreSQL bigint sequences can exceed Number.MAX_SAFE_INTEGER.
  return [...thread.messages.values()].sort((a, b) => {
    const diff = BigInt(a.sequence) - BigInt(b.sequence);
    return diff > 0n ? 1 : diff < 0n ? -1 : 0;
  });
}

export function outgoing(recipientAccountId, text) {
  const body = text.trim();
  if (!body || body.length > 4000) return;
  return { recipientAccountId, clientMessageId: crypto.randomUUID(), body };
}

export function visibleIncoming(history, thread) {
  const viewport = history.getBoundingClientRect();
  const rows = history.querySelectorAll('[data-incoming]');
  for (let index = rows.length - 1; index >= 0; index--) {
    const rect = rows[index].getBoundingClientRect();
    if (rect.bottom <= viewport.top) break;
    if (rect.bottom <= viewport.bottom + 1 && rect.top < viewport.bottom) {
      const message = thread.messages.get(rows[index].dataset.incoming);
      if (message && BigInt(message.sequence) > thread.marked) return message;
      break;
    }
  }
}

// History, conversation snapshots and SSE can complete in any order.
export function newerReceipt(previous, next) {
  if (!next?.messageId || typeof next.messageId !== 'string' ||
      typeof next.sequence !== 'string' || !/^[1-9]\d{0,18}$/.test(next.sequence)) return previous;
  if (previous && BigInt(next.sequence) <= BigInt(previous.sequence)) return previous;
  return { messageId: next.messageId, sequence: next.sequence };
}

// Advance the durable anchor only after a complete backfill. A live event
// arriving in the meantime is not proof that all preceding events arrived.
export async function historyPage(request, peerId, { cursor, anchor } = {}) {
  const messages = [];
  const cursors = new Set();
  let peerRead;
  do {
    const query = new URLSearchParams({ limit: '30' });
    if (cursor) query.set('cursor', cursor);
    const page = await request('/messages/' + encodeURIComponent(peerId) + '?' + query);
    peerRead = newerReceipt(peerRead, page.peerRead);
    messages.push(...page.messages);
    cursor = page.nextCursor;
    if (!anchor || page.messages.some(item => item.id === anchor)) break;
    if (cursors.has(cursor)) throw new Error('Invalid message cursor');
    cursors.add(cursor);
  } while (cursor);
  return { messages, nextCursor: cursor, peerRead };
}

export const features = {
  enabled: '서비스', friends: '친구', messages: '메시지', presence: '접속 상태', extensions: '확장 이벤트',
};

export function flags(value) {
  const enabled = value.enabled === true;
  const friends = enabled && value.friends === true;
  const messages = friends && value.messages === true;
  const presence = friends && value.presence === true;
  const extensions = presence && value.extensions === true;
  return { enabled, friends, messages, presence, extensions };
}

export function editable(service) {
  return !service.builtin && service.serviceKey !== 'chat' && service.status === 'active';
}

export function canToggle(service, draft, key) {
  if (!editable(service)) return false;
  if (key === 'enabled') return true;
  if (key === 'friends') return draft.enabled;
  if (key === 'extensions') return draft.presence;
  return draft.friends;
}

export function servicePatch(service, draft) {
  if (!editable(service)) throw new Error('Read only');
  return { ...flags(draft), revision: service.revision };
}
