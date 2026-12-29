import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import {
  applyMileageRulesForEvent,
  getMileageEarningOpportunitiesForFriend,
  processPendingMileageEvents,
} from '../src/mileage.js';

// The multiplier lookup as it was before it was rewritten to start from the
// friend. It reads every row of friend_tags per call; it is kept here only as
// the reference the new lookup must agree with.
const REFERENCE_SQL = `WITH identity AS (SELECT user_id FROM friends WHERE id = ?)
  SELECT t.mileage_multiplier_bps AS bps, t.id AS tag_id, t.name AS tag_name
    FROM friend_tags ft
    JOIN friends f ON f.id = ft.friend_id
    JOIN tags t ON t.id = ft.tag_id
    LEFT JOIN identity i ON 1 = 1
   WHERE t.mileage_multiplier_bps IS NOT NULL
     AND ft.assigned_at <= ?
     AND (f.id = ? OR (i.user_id IS NOT NULL AND f.user_id = i.user_id))
   ORDER BY t.mileage_multiplier_priority DESC, ft.assigned_at DESC, t.id ASC
   LIMIT 1`;

type Captured = { sql: string; params: unknown[] };
type MultiplierRow = { bps: number; tag_id: string; tag_name: string } | undefined;

const AT = '2026-08-10T10:00:00.000+09:00';
const LATER = '2026-08-10T10:05:00.000+09:00';

const BENIGN = /duplicate column name|already exists/i;

/** schema.sql plus every migration, the way an upgraded database is built (seeds the built-in rules). */
function setupSqlite() {
  const db = new Database(':memory:');
  const files = [new URL('../schema.sql', import.meta.url),
    ...readdirSync(new URL('../migrations/', import.meta.url)).filter((name) => name.endsWith('.sql')).sort()
      .map((name) => new URL(`../migrations/${name}`, import.meta.url))];
  for (const file of files) {
    for (const statement of readFileSync(file, 'utf8').split(/;\s*(?:\r?\n|$)/).map((item) => item.trim()).filter(Boolean)) {
      try { db.exec(statement); } catch (error) {
        if (!BENIGN.test(error instanceof Error ? error.message : String(error))) throw error;
      }
    }
  }
  db.exec(`INSERT INTO users (id) VALUES ('user-1'), ('user-2');
           INSERT INTO friends (id, line_user_id, user_id) VALUES
             ('solo', 'U-solo', NULL),
             ('other', 'U-other', NULL),
             ('linked-a', 'U-linked-a', 'user-1'),
             ('linked-b', 'U-linked-b', 'user-1'),
             ('stranger', 'U-stranger', 'user-2');`);
  return db;
}

function asD1(sqlite: Database.Database, captured: Captured[] = []): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          const statement = sqlite.prepare(sql);
          const record = () => {
            if (sql.includes('mileage_multiplier_bps')) captured.push({ sql, params });
          };
          return {
            async run() {
              record();
              const result = statement.run(...params);
              return { success: true, results: [], meta: { changes: result.changes } };
            },
            async first<T>() { record(); return (statement.get(...params) as T) ?? null; },
            async all<T>() { record(); return { success: true, results: statement.all(...params) as T[], meta: {} }; },
          };
        },
      };
    },
  } as unknown as D1Database;
}

function tag(sqlite: Database.Database, id: string, bps: number | null, priority = 0) {
  sqlite.prepare(
    `INSERT INTO tags (id, name, mileage_multiplier_bps, mileage_multiplier_priority) VALUES (?, ?, ?, ?)`,
  ).run(id, `name of ${id}`, bps, priority);
}

function assign(sqlite: Database.Database, friendId: string, tagId: string, assignedAt = '2026-08-01T00:00:00.000') {
  sqlite.prepare(`INSERT INTO friend_tags (friend_id, tag_id, assigned_at) VALUES (?, ?, ?)`)
    .run(friendId, tagId, assignedAt);
}

/** The single multiplier lookup the production code issues for one friend. */
async function captureLookup(sqlite: Database.Database, friendId: string, at: string): Promise<Captured> {
  const captured: Captured[] = [];
  await getMileageEarningOpportunitiesForFriend(asD1(sqlite, captured), friendId, { now: at });
  expect(captured).toHaveLength(1);
  return captured[0];
}

/** Re-run the captured production statement for another friend / time. */
function runLookup(sqlite: Database.Database, lookup: Captured, from: { friendId: string; at: string },
  to: { friendId: string; at: string }): MultiplierRow {
  const params = lookup.params.map((value) =>
    value === from.friendId ? to.friendId : value === from.at ? to.at : value);
  return sqlite.prepare(lookup.sql).get(...params) as MultiplierRow;
}

function reference(sqlite: Database.Database, friendId: string, at: string): MultiplierRow {
  return sqlite.prepare(REFERENCE_SQL).get(friendId, at, friendId) as MultiplierRow;
}

/** Grant the built-in form reward (base 10) and return what the ledger recorded. */
async function grantForm(sqlite: Database.Database, friendId: string, key: string) {
  const db = asD1(sqlite);
  await applyMileageRulesForEvent(db, {
    eventType: 'form_submitted', source: 'form', sourceEventId: key,
    friendId, subjectKey: key, occurredAt: AT,
  });
  await processPendingMileageEvents(db, { now: LATER });
  return sqlite.prepare(
    `SELECT amount,
            json_extract(metadata, '$.baseAmount') AS base,
            json_extract(metadata, '$.multiplierBps') AS bps,
            json_extract(metadata, '$.multiplierTagId') AS tag_id,
            json_extract(metadata, '$.multiplierTagName') AS tag_name
       FROM mileage_ledger WHERE source_event_id = ?`,
  ).all(key);
}

describe('mileage multiplier lookup', () => {
  let sqlite: Database.Database;
  beforeEach(() => {
    // Queue rows become available at the wall-clock time they were written.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(AT));
    sqlite = setupSqlite();
  });
  afterEach(() => {
    sqlite.close();
    vi.useRealTimers();
  });

  async function expectSameAsReference(friendId: string, at = AT) {
    const lookup = await captureLookup(sqlite, friendId, at);
    const actual = sqlite.prepare(lookup.sql).get(...lookup.params) as MultiplierRow;
    expect(actual).toEqual(reference(sqlite, friendId, at));
    return actual;
  }

  it('grants the base amount when no tag has a multiplier', async () => {
    tag(sqlite, 'plain', null);
    assign(sqlite, 'solo', 'plain');
    expect(await expectSameAsReference('solo')).toBeUndefined();
    expect(await grantForm(sqlite, 'solo', 'form-none'))
      .toEqual([{ amount: 10, base: 10, bps: 10000, tag_id: null, tag_name: null }]);
  });

  it('applies the multiplier of a tag the friend holds', async () => {
    tag(sqlite, 'gold', 15000, 10);
    assign(sqlite, 'solo', 'gold');
    expect(await expectSameAsReference('solo')).toEqual({ bps: 15000, tag_id: 'gold', tag_name: 'name of gold' });
    expect(await grantForm(sqlite, 'solo', 'form-one'))
      .toEqual([{ amount: 15, base: 10, bps: 15000, tag_id: 'gold', tag_name: 'name of gold' }]);
  });

  it('picks by priority, then latest assignment, then lowest tag id', async () => {
    tag(sqlite, 'low', 30000, 1);
    tag(sqlite, 'high-old', 12000, 5);
    tag(sqlite, 'high-new-b', 20000, 5);
    tag(sqlite, 'high-new-a', 15000, 5);
    assign(sqlite, 'solo', 'low', '2026-08-09T00:00:00.000');
    assign(sqlite, 'solo', 'high-old', '2026-08-01T00:00:00.000');
    expect((await expectSameAsReference('solo'))?.tag_id).toBe('high-old');
    assign(sqlite, 'solo', 'high-new-b', '2026-08-05T00:00:00.000');
    expect((await expectSameAsReference('solo'))?.tag_id).toBe('high-new-b');
    assign(sqlite, 'solo', 'high-new-a', '2026-08-05T00:00:00.000');
    expect((await expectSameAsReference('solo'))?.tag_id).toBe('high-new-a');
    expect(await grantForm(sqlite, 'solo', 'form-many'))
      .toEqual([{ amount: 15, base: 10, bps: 15000, tag_id: 'high-new-a', tag_name: 'name of high-new-a' }]);
  });

  it('ignores multiplier tags held only by other people', async () => {
    tag(sqlite, 'gold', 15000, 10);
    assign(sqlite, 'other', 'gold');
    assign(sqlite, 'stranger', 'gold');
    expect(await expectSameAsReference('solo')).toBeUndefined();
    expect(await expectSameAsReference('linked-a')).toBeUndefined();
    expect(await grantForm(sqlite, 'solo', 'form-others'))
      .toEqual([{ amount: 10, base: 10, bps: 10000, tag_id: null, tag_name: null }]);
    expect(await grantForm(sqlite, 'linked-a', 'form-others-linked'))
      .toEqual([{ amount: 10, base: 10, bps: 10000, tag_id: null, tag_name: null }]);
  });

  it('uses a tag held by another friend row of the same user', async () => {
    tag(sqlite, 'gold', 15000, 10);
    tag(sqlite, 'silver', 12000, 5);
    assign(sqlite, 'linked-b', 'gold');
    assign(sqlite, 'linked-a', 'silver');
    expect((await expectSameAsReference('linked-a'))?.tag_id).toBe('gold');
    expect((await expectSameAsReference('linked-b'))?.tag_id).toBe('gold');
    expect(await grantForm(sqlite, 'linked-a', 'form-linked'))
      .toEqual([{ amount: 15, base: 10, bps: 15000, tag_id: 'gold', tag_name: 'name of gold' }]);
  });

  it('ignores a tag assigned after the event and an unknown friend', async () => {
    tag(sqlite, 'gold', 15000, 10);
    assign(sqlite, 'solo', 'gold', '2026-08-10T10:00:01.000+09:00');
    expect(await expectSameAsReference('solo')).toBeUndefined();
    expect(await expectSameAsReference('solo', '2026-08-10T10:00:01.000+09:00'))
      .toEqual({ bps: 15000, tag_id: 'gold', tag_name: 'name of gold' });
    const lookup = await captureLookup(sqlite, 'solo', AT);
    expect(runLookup(sqlite, lookup, { friendId: 'solo', at: AT }, { friendId: 'missing', at: LATER }))
      .toBeUndefined();
    expect(reference(sqlite, 'missing', LATER)).toBeUndefined();
  });

  it('does not grant twice when the same event is delivered again', async () => {
    tag(sqlite, 'gold', 15000, 10);
    assign(sqlite, 'solo', 'gold');
    await grantForm(sqlite, 'solo', 'form-twice');
    const again = await grantForm(sqlite, 'solo', 'form-twice');
    expect(again).toEqual([{ amount: 15, base: 10, bps: 15000, tag_id: 'gold', tag_name: 'name of gold' }]);
  });
});

describe('mileage multiplier lookup at 3,500 friends / 5,800 tag assignments', () => {
  const FRIENDS = 3500;
  const ASSIGNMENTS = 5800;
  const TAGS = 60;

  // Deterministic pseudo-random numbers so a failure can be reproduced.
  function generator(seed: number) {
    let state = seed;
    return (bound: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state % bound;
    };
  }

  function populate(multiplierTags: number) {
    const sqlite = new Database(':memory:');
    sqlite.exec(readFileSync(new URL('../bootstrap.sql', import.meta.url), 'utf8'));
    const next = generator(20261228);
    const insertUser = sqlite.prepare(`INSERT INTO users (id) VALUES (?)`);
    const insertFriend = sqlite.prepare(`INSERT INTO friends (id, line_user_id, user_id) VALUES (?, ?, ?)`);
    const insertTag = sqlite.prepare(
      `INSERT INTO tags (id, name, mileage_multiplier_bps, mileage_multiplier_priority) VALUES (?, ?, ?, ?)`);
    const insertAssignment = sqlite.prepare(
      `INSERT OR IGNORE INTO friend_tags (friend_id, tag_id, assigned_at) VALUES (?, ?, ?)`);
    sqlite.transaction(() => {
      for (let i = 0; i < 1200; i += 1) insertUser.run(`u-${i}`);
      // 2,000 friend rows share 1,200 users (so some users have several rows);
      // the other 1,500 have no user at all.
      for (let i = 0; i < FRIENDS; i += 1) insertFriend.run(`f-${i}`, `line-${i}`, i < 2000 ? `u-${i % 1200}` : null);
      // Few distinct priorities and days, so ties on both are common.
      for (let i = 0; i < TAGS; i += 1) {
        insertTag.run(`t-${i}`, `tag ${i}`, i < multiplierTags ? 11000 + i * 500 : null, i % 3);
      }
      let assigned = 0;
      while (assigned < ASSIGNMENTS) {
        const day = String(1 + next(28)).padStart(2, '0');
        assigned += insertAssignment.run(
          `f-${next(FRIENDS)}`, `t-${next(TAGS)}`, `2026-07-${day}T00:00:00.000`).changes;
      }
    })();
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM friend_tags`).get()).toEqual({ n: ASSIGNMENTS });
    return sqlite;
  }

  function plan(sqlite: Database.Database, sql: string, params: unknown[]): string[] {
    return (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
      .map((row) => row.detail);
  }

  /** Table scans in a plan. "SCAN CONSTANT ROW" is the literal friend id, not a table. */
  const scans = (details: string[]) => details.filter((d) => d.startsWith('SCAN ') && d !== 'SCAN CONSTANT ROW');

  for (const multiplierTags of [0, 1, 12]) {
    it(`matches the reference for every friend without scanning (${multiplierTags} multiplier tags)`, async () => {
      const sqlite = populate(multiplierTags);
      const from = { friendId: 'f-0', at: '2026-07-15T00:00:00.000' };
      const lookup = await captureLookup(sqlite, from.friendId, from.at);

      // The reference really is the full scan this change removes.
      expect(scans(plan(sqlite, REFERENCE_SQL, [from.friendId, from.at, from.friendId]))).toEqual(['SCAN ft']);

      const check = () => {
        const details = plan(sqlite, lookup.sql, lookup.params);
        expect(scans(details), details.join('\n')).toEqual([]);
        expect(details.some((d) => /^SEARCH ft USING INDEX \S+ \(friend_id=\?\)$/.test(d)), details.join('\n')).toBe(true);
        expect(details.some((d) => /^SEARCH t USING INDEX \S+ \(id=\?\)$/.test(d)), details.join('\n')).toBe(true);
      };
      check();

      let withMultiplier = 0;
      for (let i = 0; i < FRIENDS; i += 1) {
        // Mid-month, so about half of the assignments are "not yet assigned".
        const to = { friendId: `f-${i}`, at: i % 2 ? '2026-07-15T00:00:00.000' : '2026-08-01T00:00:00.000' };
        const actual = runLookup(sqlite, lookup, from, to);
        expect(actual, to.friendId).toEqual(reference(sqlite, to.friendId, to.at));
        if (actual) withMultiplier += 1;
      }
      if (multiplierTags === 0) expect(withMultiplier).toBe(0);
      else expect(withMultiplier).toBeGreaterThan(0);

      // Table statistics can change the planner's choices; the scan must not come back.
      sqlite.exec('ANALYZE');
      check();
      sqlite.close();
    }, 60_000);
  }
});
