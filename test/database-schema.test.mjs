import assert from 'node:assert/strict';
import test from 'node:test';

import { DatabaseService } from '../dist/database/database.service.js';

function normalize(sql) {
  return sql.replace(/\s+/g, ' ').trim();
}

async function captureMigration(t) {
  const database = new DatabaseService();
  const queries = [];
  database.query = async (sql) => {
    queries.push(normalize(sql));
    return { rows: [], rowCount: 0 };
  };
  t.after(() => database.onModuleDestroy());
  await database.ready();
  return queries;
}

test('new chat account schemas allow accounts without a local login id', async (t) => {
  const queries = await captureMigration(t);
  const createAccounts = queries.find((sql) => sql.startsWith('CREATE TABLE IF NOT EXISTS chat_accounts'));

  assert.ok(createAccounts);
  assert.match(createAccounts, /login_id text NULL,/);
  assert.doesNotMatch(createAccounts, /login_id text NOT NULL/);
});

test('migration upgrades legacy login ids before retaining the unique index', async (t) => {
  const queries = await captureMigration(t);
  const createPosition = queries.findIndex((sql) => sql.startsWith('CREATE TABLE IF NOT EXISTS chat_accounts'));
  const nullablePosition = queries.indexOf('ALTER TABLE chat_accounts ALTER COLUMN login_id DROP NOT NULL');
  const normalizePosition = queries.indexOf("UPDATE chat_accounts SET login_id = NULL WHERE login_id = ''");
  const uniquePosition = queries.indexOf(
    'CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_accounts_login_id ON chat_accounts(login_id)',
  );

  assert.ok(createPosition >= 0);
  assert.ok(nullablePosition > createPosition);
  assert.ok(normalizePosition > nullablePosition);
  assert.ok(uniquePosition > normalizePosition);
});

test('forward upgrade changes only the legacy empty sentinel and is non-destructive', async (t) => {
  const queries = await captureMigration(t);
  const accountMutations = queries.filter((sql) =>
    /^(ALTER|UPDATE|DELETE|DROP|TRUNCATE) (TABLE )?chat_accounts\b/.test(sql),
  );

  assert.deepEqual(accountMutations, [
    'ALTER TABLE chat_accounts ALTER COLUMN login_id DROP NOT NULL',
    "UPDATE chat_accounts SET login_id = NULL WHERE login_id = ''",
  ]);
  assert.equal(
    queries.filter((sql) => sql ===
      'CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_accounts_login_id ON chat_accounts(login_id)').length,
    1,
  );
  assert.equal(queries.some((sql) => /\b(DROP TABLE|TRUNCATE|DELETE FROM)\b/.test(sql)), false);
});
