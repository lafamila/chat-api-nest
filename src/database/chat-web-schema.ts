import type { Queryable } from './database.service';
import { listEnv } from '../config/env';

export async function migrateChatWeb(db: Queryable): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS chat_catalog_state (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      synced_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS chat_service_policies (
      service_key text PRIMARY KEY,
      auth_id uuid UNIQUE,
      name text NOT NULL,
      category text NOT NULL DEFAULT 'other',
      status text NOT NULL CHECK (status IN ('active', 'disabled', 'archived')),
      enabled boolean NOT NULL DEFAULT false,
      friends boolean NOT NULL DEFAULT false,
      messages boolean NOT NULL DEFAULT false,
      presence boolean NOT NULL DEFAULT false,
      extensions boolean NOT NULL DEFAULT false,
      revision integer NOT NULL DEFAULT 1,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK (NOT enabled OR status = 'active'),
      CHECK (NOT friends OR enabled),
      CHECK (NOT messages OR friends),
      CHECK (NOT presence OR friends),
      CHECK (NOT extensions OR presence)
    );
    CREATE TABLE IF NOT EXISTS chat_policy_changes (
      id bigserial PRIMARY KEY,
      actor_id text,
      service_key text NOT NULL,
      before_flags jsonb NOT NULL,
      after_flags jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS chat_catalog_receipts (
      event_id uuid PRIMARY KEY,
      received_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_chat_catalog_expiry ON chat_catalog_receipts(received_at);
    CREATE INDEX IF NOT EXISTS idx_chat_service_sessions ON chat_sessions(service_key, expires_at) WHERE revoked_at IS NULL;
    CREATE TABLE IF NOT EXISTS chat_web_sessions (
      cookie_hash text PRIMARY KEY,
      session_id uuid NOT NULL UNIQUE REFERENCES chat_sessions(id) ON DELETE CASCADE,
      sealed_tokens text NOT NULL,
      expires_at timestamptz NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_web_expiry ON chat_web_sessions(expires_at)
  `);

  // The marker and all seed rows commit together. An empty first list is also final.
  const legacy = [...new Set(listEnv('AUTH_ALLOWED_SERVICE_KEYS'))]
    .filter(key => key !== 'chat' && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(key));
  await db.query(`
    WITH initial AS (
      INSERT INTO chat_catalog_state (singleton) VALUES (true)
      ON CONFLICT DO NOTHING RETURNING singleton
    )
    INSERT INTO chat_service_policies
      (service_key, name, status, enabled, friends, messages, presence, extensions)
    SELECT key, key, 'active', true, true, true, true, true
    FROM initial CROSS JOIN unnest($1::text[]) AS legacy(key)
    ON CONFLICT DO NOTHING
  `, [legacy]);
}
