import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { env } from '../config/env';
import { migrateChatWeb } from './chat-web-schema';

export interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy, Queryable {
  private readonly pool = new Pool({
    connectionString: env('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/teddy_chat'),
  });
  private readyPromise?: Promise<void>;

  async onModuleInit(): Promise<void> {
    await this.ready();
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  query<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []): Promise<QueryResult<T>> {
    return this.pool.query<T>(sql, params);
  }

  async one<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.query<T>(sql, params)).rows[0];
  }

  async transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  ready(): Promise<void> {
    this.readyPromise ??= this.migrate();
    return this.readyPromise;
  }

  private async migrate(): Promise<void> {
    await this.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    await this.query(`
      CREATE TABLE IF NOT EXISTS chat_accounts (
        account_id text PRIMARY KEY,
        login_id text NULL,
        name text NOT NULL,
        presence_preference text NOT NULL DEFAULT 'online'
          CHECK (presence_preference IN ('online', 'away', 'invisible')),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await this.query('ALTER TABLE chat_accounts ALTER COLUMN login_id DROP NOT NULL');
    await this.query("UPDATE chat_accounts SET login_id = NULL WHERE login_id = ''");
    await this.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_accounts_login_id ON chat_accounts(login_id)');
    await this.query('CREATE INDEX IF NOT EXISTS idx_chat_accounts_name ON chat_accounts(name)');

    await this.query(`
      CREATE TABLE IF NOT EXISTS chat_sessions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        token_hash text NOT NULL UNIQUE,
        account_id text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        service_key text NOT NULL,
        source_expires_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_seen_at timestamptz NOT NULL DEFAULT now(),
        revoked_at timestamptz NULL
      )
    `);
    await this.query('CREATE INDEX IF NOT EXISTS idx_chat_sessions_account ON chat_sessions(account_id, expires_at)');
    await this.query('CREATE INDEX IF NOT EXISTS idx_chat_sessions_expiry ON chat_sessions(expires_at) WHERE revoked_at IS NULL');

    await this.query(`
      CREATE TABLE IF NOT EXISTS friend_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        requester_account_id text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        recipient_account_id text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        status text NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CHECK (requester_account_id <> recipient_account_id)
      )
    `);
    await this.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_friend_requests_pending_pair
      ON friend_requests(LEAST(requester_account_id, recipient_account_id), GREATEST(requester_account_id, recipient_account_id))
      WHERE status = 'pending'
    `);
    await this.query('CREATE INDEX IF NOT EXISTS idx_friend_requests_recipient ON friend_requests(recipient_account_id, status, created_at DESC)');
    await this.query('CREATE INDEX IF NOT EXISTS idx_friend_requests_requester ON friend_requests(requester_account_id, status, created_at DESC)');

    await this.query(`
      CREATE TABLE IF NOT EXISTS friendships (
        account_low text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        account_high text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(account_low, account_high),
        CHECK (account_low < account_high)
      )
    `);
    await this.query('CREATE INDEX IF NOT EXISTS idx_friendships_high ON friendships(account_high)');

    await this.query(`
      CREATE TABLE IF NOT EXISTS account_blocks (
        blocker_account_id text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        blocked_account_id text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(blocker_account_id, blocked_account_id),
        CHECK (blocker_account_id <> blocked_account_id)
      )
    `);
    await this.query('CREATE INDEX IF NOT EXISTS idx_account_blocks_blocked ON account_blocks(blocked_account_id)');

    await this.query(`
      CREATE TABLE IF NOT EXISTS direct_messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        sequence bigserial NOT NULL UNIQUE,
        sender_account_id text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        recipient_account_id text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        client_message_id text NOT NULL,
        body text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE(sender_account_id, client_message_id),
        CHECK (sender_account_id <> recipient_account_id)
      )
    `);
    await this.query('ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS sequence bigserial');
    await this.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_direct_messages_sequence ON direct_messages(sequence)');
    await this.query('CREATE INDEX IF NOT EXISTS idx_direct_messages_pair_time ON direct_messages(sender_account_id, recipient_account_id, created_at DESC, id DESC)');
    await this.query('CREATE INDEX IF NOT EXISTS idx_direct_messages_recipient_time ON direct_messages(recipient_account_id, created_at DESC)');

    await this.query(`
      CREATE TABLE IF NOT EXISTS conversation_reads (
        reader_account_id text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        peer_account_id text NOT NULL REFERENCES chat_accounts(account_id) ON DELETE CASCADE,
        last_read_message_id uuid NULL REFERENCES direct_messages(id) ON DELETE SET NULL,
        last_read_sequence bigint NOT NULL DEFAULT 0,
        read_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(reader_account_id, peer_account_id),
        CHECK (reader_account_id <> peer_account_id)
      )
    `);
    await this.query('ALTER TABLE conversation_reads ADD COLUMN IF NOT EXISTS last_read_sequence bigint NOT NULL DEFAULT 0');
    await migrateChatWeb(this);
  }
}
