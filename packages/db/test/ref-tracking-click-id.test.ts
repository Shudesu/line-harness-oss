import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { getLatestRefTrackingPerClickId } from '../src/entry-routes.js';
import { sqliteD1 } from '../../../apps/worker/src/test-support/sqlite-d1.js';

const schema = readFileSync(new URL('../bootstrap.sql', import.meta.url), 'utf8');

// The production helper on a synthetic database, with its SQL recorded.
function setup() {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.pragma('foreign_keys = OFF');
  const insert = sqlite.prepare(
    `INSERT INTO ref_tracking(id, ref_code, friend_id, fbclid, gclid, created_at) VALUES(?, 'r', ?, ?, ?, ?)`,
  );
  const statements: string[] = [];
  const recording = {
    prepare(sql: string) {
      statements.push(sql);
      return db.prepare(sql);
    },
  } as unknown as D1Database;
  return { sqlite, recording, statements, insert };
}

const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();

describe('getLatestRefTrackingPerClickId', () => {
  it('returns the latest non-empty click ID of each type for that friend only', async () => {
    const { recording, insert } = setup();
    insert.run('1', 'F-1', null, 'G-old', at(1));
    insert.run('2', 'F-1', 'FB-old', null, at(2));
    insert.run('3', 'F-1', 'FB-new', null, at(3));
    insert.run('4', 'F-1', null, '', at(4));
    insert.run('5', 'F-2', null, 'G-other', at(5));

    const rows = await getLatestRefTrackingPerClickId(recording, 'F-1');
    expect(rows.map((r) => r.id)).toEqual(['3', '1']);
  });

  it.each([24, 2_400, 24_000])(
    'uses one friend-indexed table read and returns a bounded result at %i touches',
    async (size) => {
      const { sqlite, recording, statements, insert } = setup();
      sqlite.transaction(() => {
        for (let i = 0; i < size; i++) {
          insert.run(`own-${i}`, 'F-1', `FB-${i}`, null, at(i));
          insert.run(`other-${i}`, `F-other-${i}`, `FB-${i}`, `G-${i}`, at(i));
        }
      })();

      const rows = await getLatestRefTrackingPerClickId(recording, 'F-1');
      expect(rows.map((r) => r.id)).toEqual([`own-${size - 1}`]);
      expect(statements).toHaveLength(1);

      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all('F-1') as { detail: string }[];
      const details = plan.map((row) => row.detail).join('\n');
      // The table is read once, by friend; the sorts run over that subset only.
      expect(details.match(/ref_tracking USING INDEX idx_ref_tracking_friend\w* \(friend_id=\?\)/g)).toHaveLength(1);
      expect(details).not.toMatch(/SCAN ref_tracking/);
    },
  );
});
