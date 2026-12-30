import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { RealtimeService } from '../realtime/realtime.service';
import { SocialService } from '../social/social.service';

interface MessageRow {
  id: string;
  sequence: string;
  sender_account_id: string;
  recipient_account_id: string;
  client_message_id: string;
  body: string;
  created_at: Date | string;
}

interface CursorValue {
  sequence: string;
}

interface PeerReadRow {
  peer_read: { messageId: string; sequence: string } | null;
}

// Read the reverse-direction marker in the same authorized snapshot as the
// conversation. The referenced message must also belong to this exact pair.
const peerSnapshot = `
  WITH friends AS (
    SELECT CASE WHEN account_low = $1 THEN account_high ELSE account_low END AS peer_account_id
    FROM friendships
    WHERE account_low = $1 OR account_high = $1
  ), peers AS (
    SELECT f.peer_account_id,
           CASE WHEN seen.id IS NOT NULL THEN
             json_build_object('messageId', seen.id, 'sequence', seen.sequence::text)
           END AS peer_read
    FROM friends f
    LEFT JOIN conversation_reads marker
      ON marker.reader_account_id = f.peer_account_id AND marker.peer_account_id = $1
    LEFT JOIN direct_messages seen
      ON seen.id = marker.last_read_message_id
     AND seen.sender_account_id = $1 AND seen.recipient_account_id = f.peer_account_id
    WHERE NOT EXISTS (
      SELECT 1 FROM account_blocks b
      WHERE (b.blocker_account_id = $1 AND b.blocked_account_id = f.peer_account_id)
         OR (b.blocker_account_id = f.peer_account_id AND b.blocked_account_id = $1)
    )
  )`;

@Injectable()
export class MessagesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly social: SocialService,
    private readonly realtime: RealtimeService,
  ) {}

  async send(senderId: string, recipientId: string, clientMessageId: string, body: string) {
    const row = await this.db.transaction(async (client) => {
      await this.social.lockPair(client, senderId, recipientId);
      await this.social.assertFriends(senderId, recipientId, client);
      const inserted = await client.query<MessageRow>(
        `INSERT INTO direct_messages (sender_account_id, recipient_account_id, client_message_id, body)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (sender_account_id, client_message_id) DO NOTHING
         RETURNING *`,
        [senderId, recipientId, clientMessageId, body],
      );
      if (inserted.rows[0]) {
        return { row: inserted.rows[0], created: true };
      }
      const existing = (await client.query<MessageRow>(
        `SELECT * FROM direct_messages WHERE sender_account_id = $1 AND client_message_id = $2`,
        [senderId, clientMessageId],
      )).rows[0];
      if (!existing || existing.recipient_account_id !== recipientId || existing.body !== body) {
        throw new ConflictException('clientMessageId was already used with different message data');
      }
      return { row: existing, created: false };
    });
    const message = this.mapMessage(row.row);
    await this.realtime.publishToAccounts([recipientId, senderId], 'message.created', message, {
      kind: 'relationship', actorAccountId: senderId,
    });
    return { ...message, idempotentReplay: !row.created };
  }

  async history(accountId: string, peerId: string, limit: number, cursor?: string) {
    const decoded = cursor ? this.decodeCursor(cursor) : undefined;
    const result = await this.db.query<PeerReadRow & (MessageRow | { id: null })>(
      `${peerSnapshot}
       SELECT page.*, p.peer_read
       FROM peers p
       LEFT JOIN LATERAL (
         SELECT m.* FROM direct_messages m
         WHERE ((m.sender_account_id = $1 AND m.recipient_account_id = p.peer_account_id)
             OR (m.sender_account_id = p.peer_account_id AND m.recipient_account_id = $1))
           AND ($3::bigint IS NULL OR m.sequence < $3::bigint)
         ORDER BY m.sequence DESC LIMIT $4
       ) page ON true
       WHERE p.peer_account_id = $2
       ORDER BY page.sequence DESC`,
      [accountId, peerId, decoded?.sequence ?? null, limit + 1],
    );
    const peer = result.rows[0];
    if (!peer) throw new ForbiddenException('Accepted nonblocked friendship is required');
    const hasMore = result.rows.length > limit;
    const rows = result.rows.slice(0, limit).filter(row => row.id !== null);
    const last = rows.at(-1);
    return {
      messages: rows.map((row) => this.mapMessage(row)),
      ...(peer.peer_read && { peerRead: peer.peer_read }),
      nextCursor: hasMore && last ? this.encodeCursor(last) : null,
    };
  }

  async markRead(readerId: string, peerId: string, messageId: string) {
    await this.social.assertFriends(readerId, peerId);
    const updated = await this.db.one<{ read_at: Date | string; last_read_sequence: string; last_read_message_id: string }>(
      `INSERT INTO conversation_reads (
         reader_account_id, peer_account_id, last_read_message_id, last_read_sequence, read_at
       )
       SELECT $3, $2, m.id, m.sequence, m.created_at
       FROM direct_messages m
       WHERE m.id = $1 AND m.sender_account_id = $2 AND m.recipient_account_id = $3
       ON CONFLICT (reader_account_id, peer_account_id) DO UPDATE
       SET last_read_message_id = EXCLUDED.last_read_message_id,
           last_read_sequence = EXCLUDED.last_read_sequence,
           read_at = EXCLUDED.read_at
       WHERE conversation_reads.last_read_sequence < EXCLUDED.last_read_sequence
       RETURNING read_at, last_read_sequence, last_read_message_id`,
      [messageId, peerId, readerId],
    );
    if (!updated) {
      const exists = await this.db.one<{ exists: boolean }>(
        `SELECT EXISTS(
           SELECT 1 FROM direct_messages
           WHERE id = $1 AND sender_account_id = $2 AND recipient_account_id = $3
         ) AS exists`,
        [messageId, peerId, readerId],
      );
      if (!exists?.exists) {
        throw new NotFoundException('Incoming message not found');
      }
    }
    const read = updated ?? await this.db.one<{ read_at: Date | string; last_read_sequence: string; last_read_message_id: string }>(
      `SELECT r.read_at, m.sequence AS last_read_sequence, m.id AS last_read_message_id
       FROM conversation_reads r
       JOIN direct_messages m ON m.id = r.last_read_message_id
        AND m.recipient_account_id = r.reader_account_id AND m.sender_account_id = r.peer_account_id
       WHERE r.reader_account_id = $1 AND r.peer_account_id = $2`,
      [readerId, peerId],
    );
    if (!read) {
      throw new NotFoundException('Incoming message not found');
    }
    const payload = {
      accountId: readerId,
      peerAccountId: peerId,
      messageId: read.last_read_message_id,
      sequence: read.last_read_sequence,
      readAt: new Date(read.read_at).toISOString(),
    };
    await this.realtime.publishToAccounts([peerId], 'conversation.read', payload, {
      kind: 'relationship', actorAccountId: readerId,
    });
    return payload;
  }

  async conversations(accountId: string) {
    const result = await this.db.query<PeerReadRow & {
      peer_account_id: string;
      login_id: string | null;
      name: string;
      message_id: string | null;
      message_sequence: string | null;
      sender_account_id: string | null;
      recipient_account_id: string | null;
      client_message_id: string | null;
      body: string | null;
      created_at: Date | string | null;
      unread_count: string;
    }>(
      `${peerSnapshot}
       SELECT p.peer_account_id, p.peer_read, a.login_id, a.name,
              latest.id AS message_id, latest.sequence::text AS message_sequence,
              latest.sender_account_id, latest.recipient_account_id,
              latest.client_message_id, latest.body, latest.created_at,
              COALESCE(unread.count, 0)::text AS unread_count
       FROM peers p
       JOIN chat_accounts a ON a.account_id = p.peer_account_id
       LEFT JOIN LATERAL (
         SELECT m.* FROM direct_messages m
         WHERE (m.sender_account_id = $1 AND m.recipient_account_id = p.peer_account_id)
            OR (m.sender_account_id = p.peer_account_id AND m.recipient_account_id = $1)
         ORDER BY m.sequence DESC LIMIT 1
       ) latest ON true
       LEFT JOIN conversation_reads reads
         ON reads.reader_account_id = $1 AND reads.peer_account_id = p.peer_account_id
       LEFT JOIN LATERAL (
         SELECT count(*) FROM direct_messages incoming
         WHERE incoming.sender_account_id = p.peer_account_id
           AND incoming.recipient_account_id = $1
           AND incoming.sequence > COALESCE(reads.last_read_sequence, 0)
       ) unread ON true
       ORDER BY latest.created_at DESC NULLS LAST, a.name`,
      [accountId],
    );
    return result.rows.map((row) => ({
      peer: { id: row.peer_account_id, loginId: row.login_id, name: row.name },
      ...(row.peer_read && { peerRead: row.peer_read }),
      latestMessage: row.message_id ? this.mapMessage({
        id: row.message_id,
        sequence: row.message_sequence!,
        sender_account_id: row.sender_account_id!,
        recipient_account_id: row.recipient_account_id!,
        client_message_id: row.client_message_id!,
        body: row.body!,
        created_at: row.created_at!,
      }) : null,
      unreadCount: Number(row.unread_count),
    }));
  }

  private mapMessage(row: MessageRow) {
    return {
      id: row.id,
      sequence: row.sequence,
      senderAccountId: row.sender_account_id,
      recipientAccountId: row.recipient_account_id,
      clientMessageId: row.client_message_id,
      body: row.body,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  private encodeCursor(row: MessageRow): string {
    return Buffer.from(JSON.stringify({ sequence: row.sequence } satisfies CursorValue)).toString('base64url');
  }

  private decodeCursor(cursor: string): CursorValue {
    if (cursor.length > 256) {
      throw new BadRequestException('Invalid cursor');
    }
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as CursorValue;
      if (!/^[1-9][0-9]*$/.test(parsed.sequence)
        || BigInt(parsed.sequence) > 9_223_372_036_854_775_807n) {
        throw new Error();
      }
      return parsed;
    } catch {
      throw new BadRequestException('Invalid cursor');
    }
  }
}
