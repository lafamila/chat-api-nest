import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService, Queryable } from '../database/database.service';
import { AuthDirectoryService } from '../auth/auth-directory.service';
import { RealtimeService } from '../realtime/realtime.service';

interface AccountRow {
  account_id: string;
  login_id: string | null;
  name: string;
}

interface RequestRow {
  id: string;
  requester_account_id: string;
  recipient_account_id: string;
  status: string;
  created_at: Date | string;
  updated_at: Date | string;
  requester_login_id?: string | null;
  requester_name?: string;
  recipient_login_id?: string | null;
  recipient_name?: string;
}

@Injectable()
export class SocialService {
  constructor(
    private readonly db: DatabaseService,
    private readonly realtime: RealtimeService,
    private readonly directory: AuthDirectoryService,
  ) {}

  async profile(accountId: string) {
    const row = await this.account(this.db, accountId);
    if (!row) {
      throw new NotFoundException('Account not found');
    }
    return this.mapAccount(row);
  }

  async updateProfile(accountId: string, name: string) {
    const row = await this.db.one<AccountRow>(
      `UPDATE chat_accounts SET name = $2, updated_at = now()
       WHERE account_id = $1 RETURNING account_id, login_id, name`,
      [accountId, name],
    );
    if (!row) {
      throw new NotFoundException('Account not found');
    }
    return this.mapAccount(row);
  }

  async lookup(requesterId: string, selector: { loginId?: string; name?: string }) {
    await this.directory.importExact(selector);
    const field = selector.loginId !== undefined ? 'login_id' : 'name';
    const value = selector.loginId ?? selector.name;
    const result = await this.db.query<AccountRow>(
      `SELECT a.account_id, a.login_id, a.name
       FROM chat_accounts a
       WHERE LOWER(a.${field}) = LOWER($2) AND a.account_id <> $1
         AND NOT EXISTS (
           SELECT 1 FROM account_blocks b
           WHERE (b.blocker_account_id = $1 AND b.blocked_account_id = a.account_id)
              OR (b.blocked_account_id = $1 AND b.blocker_account_id = a.account_id)
         )
       ORDER BY a.account_id
       LIMIT 20`,
      [requesterId, value],
    );
    return result.rows.map((row) => this.mapAccount(row));
  }

  async createRequest(requesterId: string, recipientId: string) {
    const row = await this.db.transaction(async (client) => {
      await this.lockPair(client, requesterId, recipientId);
      await this.assertCanRelate(client, requesterId, recipientId);
      const friendship = await client.query(
        `SELECT 1 FROM friendships WHERE account_low = LEAST($1, $2) AND account_high = GREATEST($1, $2)`,
        [requesterId, recipientId],
      );
      if ((friendship.rowCount ?? 0) > 0) {
        throw new ConflictException('Accounts are already friends');
      }
      try {
        const inserted = await client.query<RequestRow>(
          `INSERT INTO friend_requests (requester_account_id, recipient_account_id)
           VALUES ($1, $2)
           RETURNING *`,
          [requesterId, recipientId],
        );
        return inserted.rows[0];
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException('A pending friend request already exists');
        }
        throw error;
      }
    });
    await this.realtime.publishToAccounts([recipientId], 'friend-request.created', this.mapRequest(row), {
      kind: 'notBlocked', actorAccountId: requesterId,
    });
    return this.mapRequest(row);
  }

  async listRequests(accountId: string) {
    const result = await this.db.query<RequestRow>(
      `SELECT r.*,
              requester.login_id AS requester_login_id, requester.name AS requester_name,
              recipient.login_id AS recipient_login_id, recipient.name AS recipient_name
       FROM friend_requests r
       JOIN chat_accounts requester ON requester.account_id = r.requester_account_id
       JOIN chat_accounts recipient ON recipient.account_id = r.recipient_account_id
       WHERE r.status = 'pending'
         AND (r.requester_account_id = $1 OR r.recipient_account_id = $1)
       ORDER BY r.created_at DESC`,
      [accountId],
    );
    return {
      incoming: result.rows.filter((row) => row.recipient_account_id === accountId).map((row) => this.mapRequest(row)),
      outgoing: result.rows.filter((row) => row.requester_account_id === accountId).map((row) => this.mapRequest(row)),
    };
  }

  async acceptRequest(accountId: string, requestId: string) {
    const row = await this.db.transaction(async (client) => {
      const candidate = await this.pendingRequest(client, requestId);
      await this.lockPair(client, candidate.requester_account_id, candidate.recipient_account_id);
      const request = await this.lockPendingRequest(client, requestId);
      if (request.recipient_account_id !== accountId) {
        throw new ForbiddenException('Only the recipient can accept this request');
      }
      await this.assertCanRelate(client, request.requester_account_id, request.recipient_account_id);
      await client.query(
        `INSERT INTO friendships (account_low, account_high)
         VALUES (LEAST($1, $2), GREATEST($1, $2)) ON CONFLICT DO NOTHING`,
        [request.requester_account_id, request.recipient_account_id],
      );
      return this.updateRequest(client, requestId, 'accepted');
    });
    await this.realtime.publishToAccounts(
      [row.requester_account_id, row.recipient_account_id],
      'friend-request.accepted',
      this.mapRequest(row),
      { kind: 'relationship', actorAccountId: row.requester_account_id },
    );
    return this.mapRequest(row);
  }

  async rejectRequest(accountId: string, requestId: string) {
    return this.finishRequest(accountId, requestId, 'rejected', 'recipient_account_id');
  }

  async cancelRequest(accountId: string, requestId: string) {
    return this.finishRequest(accountId, requestId, 'cancelled', 'requester_account_id');
  }

  async listFriends(accountId: string) {
    const result = await this.db.query<AccountRow>(
      `SELECT a.account_id, a.login_id, a.name
       FROM friendships f
       JOIN chat_accounts a
         ON a.account_id = CASE WHEN f.account_low = $1 THEN f.account_high ELSE f.account_low END
       WHERE (f.account_low = $1 OR f.account_high = $1)
         AND NOT EXISTS (
           SELECT 1 FROM account_blocks b
           WHERE (b.blocker_account_id = $1 AND b.blocked_account_id = a.account_id)
              OR (b.blocked_account_id = $1 AND b.blocker_account_id = a.account_id)
         )
       ORDER BY a.name, a.login_id`,
      [accountId],
    );
    return result.rows.map((row) => this.mapAccount(row));
  }

  async removeFriend(accountId: string, friendId: string): Promise<void> {
    const result = await this.db.transaction(async (client) => {
      await this.lockPair(client, accountId, friendId);
      return client.query(
        `DELETE FROM friendships
         WHERE account_low = LEAST($1, $2) AND account_high = GREATEST($1, $2)`,
        [accountId, friendId],
      );
    });
    if ((result.rowCount ?? 0) === 0) {
      throw new NotFoundException('Friendship not found');
    }
    await this.realtime.publishToAccounts([friendId], 'friend.removed', { accountId });
  }

  async block(blockerId: string, blockedId: string) {
    const account = await this.db.transaction(async (client) => {
      if (blockerId === blockedId) {
        throw new ConflictException('Cannot block your own account');
      }
      await this.lockPair(client, blockerId, blockedId);
      const target = await this.account(client, blockedId);
      if (!target) {
        throw new NotFoundException('Account not found');
      }
      await client.query(
        `INSERT INTO account_blocks (blocker_account_id, blocked_account_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [blockerId, blockedId],
      );
      await client.query(
        `DELETE FROM friendships
         WHERE account_low = LEAST($1, $2) AND account_high = GREATEST($1, $2)`,
        [blockerId, blockedId],
      );
      await client.query(
        `UPDATE friend_requests SET status = 'cancelled', updated_at = now()
         WHERE status = 'pending'
           AND LEAST(requester_account_id, recipient_account_id) = LEAST($1, $2)
           AND GREATEST(requester_account_id, recipient_account_id) = GREATEST($1, $2)`,
        [blockerId, blockedId],
      );
      return target;
    });
    await this.realtime.publishToAccounts([blockedId], 'relationship.blocked', { accountId: blockerId });
    return this.mapAccount(account);
  }

  async unblock(blockerId: string, blockedId: string): Promise<void> {
    const result = await this.db.transaction(async (client) => {
      await this.lockPair(client, blockerId, blockedId);
      return client.query(
        'DELETE FROM account_blocks WHERE blocker_account_id = $1 AND blocked_account_id = $2',
        [blockerId, blockedId],
      );
    });
    if ((result.rowCount ?? 0) === 0) {
      throw new NotFoundException('Block not found');
    }
  }

  async listBlocks(accountId: string) {
    const result = await this.db.query<AccountRow & { created_at: Date | string }>(
      `SELECT a.account_id, a.login_id, a.name, b.created_at
       FROM account_blocks b
       JOIN chat_accounts a ON a.account_id = b.blocked_account_id
       WHERE b.blocker_account_id = $1 ORDER BY b.created_at DESC`,
      [accountId],
    );
    return result.rows.map((row) => ({ ...this.mapAccount(row), createdAt: new Date(row.created_at).toISOString() }));
  }

  async assertFriends(accountId: string, otherId: string, queryable: Queryable = this.db): Promise<void> {
    const result = await queryable.query(
      `SELECT 1 FROM friendships f
       WHERE f.account_low = LEAST($1, $2) AND f.account_high = GREATEST($1, $2)
         AND NOT EXISTS (
           SELECT 1 FROM account_blocks b
           WHERE (b.blocker_account_id = $1 AND b.blocked_account_id = $2)
              OR (b.blocker_account_id = $2 AND b.blocked_account_id = $1)
         )`,
      [accountId, otherId],
    );
    if ((result.rowCount ?? 0) === 0) {
      throw new ForbiddenException('Accepted nonblocked friendship is required');
    }
  }

  async lockPair(queryable: Queryable, firstId: string, secondId: string): Promise<void> {
    await queryable.query(
      `SELECT pg_advisory_xact_lock(
         hashtextextended(LEAST($1, $2) || ':' || GREATEST($1, $2), 0)
       )`,
      [firstId, secondId],
    );
  }

  private async finishRequest(accountId: string, requestId: string, status: 'rejected' | 'cancelled', owner: 'recipient_account_id' | 'requester_account_id') {
    const row = await this.db.transaction(async (client) => {
      const candidate = await this.pendingRequest(client, requestId);
      await this.lockPair(client, candidate.requester_account_id, candidate.recipient_account_id);
      const request = await this.lockPendingRequest(client, requestId);
      if (request[owner] !== accountId) {
        throw new ForbiddenException(`Only the ${owner === 'recipient_account_id' ? 'recipient' : 'requester'} can ${status === 'rejected' ? 'reject' : 'cancel'} this request`);
      }
      return this.updateRequest(client, requestId, status);
    });
    await this.realtime.publishToAccounts(
      [row.requester_account_id, row.recipient_account_id],
      `friend-request.${status}`,
      this.mapRequest(row),
      { kind: 'notBlocked', actorAccountId: accountId },
    );
    return this.mapRequest(row);
  }

  private async lockPendingRequest(queryable: Queryable, requestId: string): Promise<RequestRow> {
    const result = await queryable.query<RequestRow>(
      `SELECT * FROM friend_requests WHERE id = $1 AND status = 'pending' FOR UPDATE`,
      [requestId],
    );
    if (!result.rows[0]) {
      throw new NotFoundException('Pending friend request not found');
    }
    return result.rows[0];
  }

  private async pendingRequest(queryable: Queryable, requestId: string): Promise<RequestRow> {
    const result = await queryable.query<RequestRow>(
      `SELECT * FROM friend_requests WHERE id = $1 AND status = 'pending'`,
      [requestId],
    );
    if (!result.rows[0]) {
      throw new NotFoundException('Pending friend request not found');
    }
    return result.rows[0];
  }

  private async updateRequest(queryable: Queryable, requestId: string, status: string): Promise<RequestRow> {
    const result = await queryable.query<RequestRow>(
      `UPDATE friend_requests SET status = $2, updated_at = now() WHERE id = $1 RETURNING *`,
      [requestId, status],
    );
    return result.rows[0];
  }

  private async assertCanRelate(queryable: Queryable, firstId: string, secondId: string): Promise<void> {
    if (firstId === secondId) {
      throw new ConflictException('Cannot create a relationship with your own account');
    }
    if (!await this.account(queryable, secondId)) {
      throw new NotFoundException('Account not found');
    }
    const blocked = await queryable.query(
      `SELECT 1 FROM account_blocks
       WHERE (blocker_account_id = $1 AND blocked_account_id = $2)
          OR (blocker_account_id = $2 AND blocked_account_id = $1)`,
      [firstId, secondId],
    );
    if ((blocked.rowCount ?? 0) > 0) {
      throw new ForbiddenException('Relationship is blocked');
    }
  }

  private async account(queryable: Queryable, accountId: string): Promise<AccountRow | undefined> {
    return (await queryable.query<AccountRow>(
      'SELECT account_id, login_id, name FROM chat_accounts WHERE account_id = $1',
      [accountId],
    )).rows[0];
  }

  private mapAccount(row: AccountRow) {
    return { id: row.account_id, loginId: row.login_id, name: row.name };
  }

  private mapRequest(row: RequestRow) {
    return {
      id: row.id,
      requester: {
        id: row.requester_account_id,
        ...(row.requester_login_id !== undefined ? { loginId: row.requester_login_id, name: row.requester_name } : {}),
      },
      recipient: {
        id: row.recipient_account_id,
        ...(row.recipient_login_id !== undefined ? { loginId: row.recipient_login_id, name: row.recipient_name } : {}),
      },
      status: row.status,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === '23505');
}
