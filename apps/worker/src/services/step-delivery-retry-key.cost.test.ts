import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import {
  createStepDeliveryRetryKey,
  findPreviousStepDelivery,
  stepDeliveryRetryKeyFor,
} from './step-delivery-retry-key.js';

const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');

it('keeps the key across log retention and changes it after a real delivery', async () => {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.exec('PRAGMA foreign_keys=OFF');
  const log = (id: string, createdAt: string) =>
    sqlite
      .prepare(
        `INSERT INTO messages_log(id,friend_id,direction,message_type,content,scenario_step_id,created_at)
         VALUES (?,'f','outgoing','text','synthetic','step',?)`,
      )
      .run(id, createdAt);
  const now = new Date('2026-12-30T12:00:00+09:00');

  log('old', '2026-09-01T00:00:00.000+09:00');
  expect(await findPreviousStepDelivery(db, ['f'], 'step', now)).toBeNull();
  log('new', '2026-12-30T11:59:00.000+09:00');
  // Retention removes the old row: the latest delivery is still the same one.
  sqlite.exec("DELETE FROM messages_log WHERE id = 'old'");
  expect(await findPreviousStepDelivery(db, ['f', 'f'], 'step', now)).toBe('new');
  // The newest row wins across the enrolled and the messaged friend.
  sqlite.exec("UPDATE messages_log SET friend_id = 'g' WHERE id = 'new'");
  expect(await findPreviousStepDelivery(db, ['f', 'g'], 'step', now)).toBe('new');
  expect(await stepDeliveryRetryKeyFor(db, 'fs', ['f'], 'step')).toBe(
    await createStepDeliveryRetryKey('fs', 'step', null),
  );
  sqlite.close();
});

it('gives the same answer across a retry of a two-day revisit', async () => {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.exec('PRAGMA foreign_keys=OFF');
  sqlite.exec(`INSERT INTO messages_log(id,friend_id,direction,message_type,content,scenario_step_id,created_at)
    VALUES ('prev','f','outgoing','text','synthetic','step','2026-12-28T12:00:30.000+09:00')`);
  // Attempt just under 48h after the previous log, retry just over it.
  const attempt = await findPreviousStepDelivery(db, ['f'], 'step', new Date('2026-12-30T12:00:00+09:00'));
  const retry = await findPreviousStepDelivery(db, ['f'], 'step', new Date('2026-12-30T12:10:00+09:00'));
  expect(retry).toBe(attempt);
  sqlite.close();
});

// Records the SQL the real function issues, then measures that exact SQL with
// 1x/100x/1000x old history. VM instructions are not D1 rows.
it('does not read more as the friend history grows', async () => {
  let query = { sql: '', params: [] as unknown[] };
  const recording = {
    prepare: (sql: string) => ({
      bind: (...params: unknown[]) => {
        query = { sql, params };
        return { first: async () => null };
      },
    }),
  } as unknown as D1Database;
  await findPreviousStepDelivery(recording, ['f'], 'step');

  const result = spawnSync(
    'python3',
    [fileURLToPath(new URL('../../../../scripts/cost/step-retry-key-cost.py', import.meta.url))],
    { input: JSON.stringify({ schema, query }), encoding: 'utf8', timeout: 60_000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  console.info('step-retry-key-cost-report', result.stdout.trim());
}, 90_000);
