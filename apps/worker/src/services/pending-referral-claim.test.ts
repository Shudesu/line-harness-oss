import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { expect, it } from 'vitest';
import { claimPendingRefClicks, recordPendingRefClick } from '@line-crm/db';
import { sqliteD1 } from '../test-support/sqlite-d1.js';

const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');

it('keeps the click pending when the friend update fails, and claims it only once', async () => {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.exec(`INSERT INTO friends (id, line_user_id) VALUES ('friend', 'U1');
    CREATE TRIGGER fail_attribution BEFORE UPDATE OF ref_code ON friends BEGIN SELECT RAISE(ABORT, 'synthetic'); END;`);
  await recordPendingRefClick(db, { lineUserId: 'U1', lineAccountId: null, refCode: 'campaign', entryRouteId: null });

  await expect(claimPendingRefClicks(db, 'U1', null, 'friend')).rejects.toThrow('synthetic');
  expect(sqlite.prepare('SELECT friend_id FROM ref_tracking').get()).toEqual({ friend_id: null });

  sqlite.exec('DROP TRIGGER fail_attribution');
  expect(await claimPendingRefClicks(db, 'U1', null, 'friend')).toBe('campaign');
  expect(await claimPendingRefClicks(db, 'U1', null, 'friend')).toBeNull();
  expect(sqlite.prepare('SELECT ref_code FROM friends').get()).toEqual({ ref_code: 'campaign' });
  sqlite.close();
});
