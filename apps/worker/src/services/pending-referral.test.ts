import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { expect, it } from 'vitest';
import { claimPendingRefClicks, recordPendingRefClick } from '@line-crm/db';
import { sqliteD1 } from '../test-support/sqlite-d1.js';

it('claims recent clicks once and only for the matching LINE account', async () => {
  const { db, sqlite } = sqliteD1();
  try {
    sqlite.exec(readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8'));
    sqlite.exec("INSERT INTO friends (id, line_user_id, ref_code) VALUES ('friend', 'synthetic-user', 'first-touch')");
    const click = { lineUserId: 'synthetic-user', lineAccountId: 'account-a', entryRouteId: null };
    await recordPendingRefClick(db, { ...click, refCode: 'expired' });
    sqlite.exec("UPDATE ref_tracking SET created_at = '2000-01-01' WHERE ref_code = 'expired'");
    await recordPendingRefClick(db, { ...click, refCode: 'recent' });
    await recordPendingRefClick(db, { ...click, refCode: 'different-account', lineAccountId: 'account-b' });

    const claim = () => claimPendingRefClicks(db, click.lineUserId, click.lineAccountId, 'friend');
    expect(await Promise.all([claim(), claim()])).toEqual(['recent', null]);
    expect(sqlite.prepare('SELECT ref_code, last_ref_code FROM friends WHERE id = ?').get('friend'))
      .toEqual({ ref_code: 'first-touch', last_ref_code: 'recent' });
    expect(sqlite.prepare('SELECT friend_id, source_url FROM ref_tracking WHERE ref_code = ?').get('recent'))
      .toEqual({ friend_id: 'friend', source_url: null });
    expect(sqlite.prepare('SELECT ref_code FROM ref_tracking WHERE friend_id IS NULL ORDER BY ref_code').all())
      .toEqual([{ ref_code: 'different-account' }, { ref_code: 'expired' }]);
  } finally {
    sqlite.close();
  }
});
