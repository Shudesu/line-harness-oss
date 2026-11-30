import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { claimPendingRefClicks, getPendingRefReceipt, recordPendingRefClick } from '@line-crm/db';
import { sqliteD1 } from '../test-support/sqlite-d1.js';

it('claims recent clicks once and only for the matching LINE account', async () => {
  const { db, sqlite } = sqliteD1();
  try {
    sqlite.exec(readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8'));
    sqlite.exec("INSERT INTO friends (id, line_user_id, ref_code) VALUES ('friend', 'synthetic-user', 'first-touch')");
    const click = { lineUserId: 'synthetic-user', lineAccountId: 'account-a', entryRouteId: null };
    await recordPendingRefClick(db, { ...click, refCode: 'expired' });
    sqlite.exec("UPDATE ref_tracking SET created_at = '2000-01-01' WHERE ref_code = 'expired'");
    const id = await recordPendingRefClick(db, { ...click, refCode: 'recent' });
    const receipt = { ...click, id, refCode: 'recent' };
    expect(await getPendingRefReceipt(db, receipt)).toEqual({ friend_id: null });
    expect(await getPendingRefReceipt(db, { ...receipt, lineAccountId: 'account-b' })).toBeNull();
    await recordPendingRefClick(db, { ...click, refCode: 'different-account', lineAccountId: 'account-b' });

    sqlite.exec(`WITH RECURSIVE seq(n) AS (
      VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < 1000
    )
    INSERT INTO ref_tracking (id, ref_code, created_at)
    SELECT 'unrelated-' || n, 'unrelated', '2099-01-01' FROM seq`);
    const prepare = db.prepare.bind(db);
    const plans: string[][] = [];
    vi.spyOn(db, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql);
      if (sql.includes('rowid IN (SELECT rowid FROM ref_tracking')) {
        const bind = statement.bind.bind(statement);
        statement.bind = (...args: unknown[]) => {
          const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args) as { detail: string }[];
          plans.push(plan.map(row => row.detail));
          return bind(...args);
        };
      }
      return statement;
    });
    const claim = () => claimPendingRefClicks(db, click.lineUserId, click.lineAccountId, 'friend');
    expect(await Promise.all([claim(), claim()])).toEqual(['recent', null]);
    expect(await getPendingRefReceipt(db, receipt)).toEqual({ friend_id: 'friend' });
    expect(sqlite.prepare('SELECT ref_code, last_ref_code FROM friends WHERE id = ?').get('friend'))
      .toEqual({ ref_code: 'first-touch', last_ref_code: 'recent' });
    expect(sqlite.prepare('SELECT friend_id, source_url FROM ref_tracking WHERE ref_code = ?').get('recent'))
      .toEqual({ friend_id: 'friend', source_url: null });
    expect(sqlite.prepare("SELECT ref_code FROM ref_tracking WHERE friend_id IS NULL AND ref_code <> 'unrelated' ORDER BY ref_code").all())
      .toEqual([{ ref_code: 'different-account' }, { ref_code: 'expired' }]);
    expect(plans).toHaveLength(6);
    for (const plan of plans) {
      expect(plan).toContainEqual(expect.stringMatching(/ref_tracking USING COVERING INDEX .*\(id>\? AND id<\?\)/));
      expect(plan).not.toContainEqual(expect.stringMatching(/SCAN ref_tracking|idx_ref_tracking_friend_created/));
    }
  } finally {
    sqlite.close();
  }
});
