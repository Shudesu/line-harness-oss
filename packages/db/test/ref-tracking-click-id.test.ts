import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { getLatestRefTrackingByClickId } from '../src/entry-routes.js';
import { sqliteD1 } from '../../../apps/worker/src/test-support/sqlite-d1.js';

const schema = readFileSync(new URL('../bootstrap.sql', import.meta.url), 'utf8');

function setup() {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.pragma('foreign_keys = OFF');
  const insert = sqlite.prepare(
    `INSERT INTO ref_tracking(id, ref_code, friend_id, fbclid, gclid, created_at) VALUES(?, 'r', ?, ?, ?, ?)`,
  );
  return { db, sqlite, insert };
}

describe('getLatestRefTrackingByClickId', () => {
  it('returns the latest non-empty click ID of the requested type for that friend', async () => {
    const { db, insert } = setup();
    insert.run('1', 'F-1', null, 'G-old', '2026-01-01T00:00:00.000+09:00');
    insert.run('2', 'F-1', 'FB-new', null, '2026-01-02T00:00:00.000+09:00');
    insert.run('3', 'F-1', null, '', '2026-01-03T00:00:00.000+09:00');
    insert.run('4', 'F-2', null, 'G-other', '2026-01-04T00:00:00.000+09:00');

    expect((await getLatestRefTrackingByClickId(db, 'F-1', 'gclid'))?.gclid).toBe('G-old');
    expect((await getLatestRefTrackingByClickId(db, 'F-1', 'fbclid'))?.fbclid).toBe('FB-new');
    expect(await getLatestRefTrackingByClickId(db, 'F-1', 'ttclid')).toBeNull();
  });

  it('searches by friend through the index instead of scanning every touch', () => {
    const { sqlite } = setup();
    const plan = sqlite
      .prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM ref_tracking WHERE friend_id = ?
         AND gclid IS NOT NULL AND gclid != '' ORDER BY created_at DESC LIMIT 1`,
      )
      .all('F-1') as { detail: string }[];
    const details = plan.map((row) => row.detail).join(' ');
    expect(details).toContain('idx_ref_tracking_friend_created (friend_id=?)');
    expect(details).not.toContain('TEMP B-TREE');
  });
});
