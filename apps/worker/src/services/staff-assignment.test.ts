import { describe, expect, test } from 'vitest';
import {
  claimFirstFreeStaff,
  countBookingsByStaffForDate,
  MAX_CLAIM_ATTEMPTS,
  orderAssignmentCandidates,
} from './staff-assignment.js';

describe('orderAssignmentCandidates', () => {
  test('当日の予約件数が少ないスタッフを優先する', () => {
    expect(
      orderAssignmentCandidates([
        { staffId: 'b', dayBookingCount: 3 },
        { staffId: 'a', dayBookingCount: 1 },
        { staffId: 'c', dayBookingCount: 2 },
      ]),
    ).toEqual(['a', 'c', 'b']);
  });

  test('同数ならスタッフ ID 順（決定性のため）', () => {
    expect(
      orderAssignmentCandidates([
        { staffId: 'c', dayBookingCount: 0 },
        { staffId: 'a', dayBookingCount: 0 },
        { staffId: 'b', dayBookingCount: 0 },
      ]),
    ).toEqual(['a', 'b', 'c']);
  });

  test('入力を破壊しない', () => {
    const input = [
      { staffId: 'b', dayBookingCount: 1 },
      { staffId: 'a', dayBookingCount: 0 },
    ];
    orderAssignmentCandidates(input);
    expect(input[0].staffId).toBe('b');
  });

  test('候補なしなら空', () => {
    expect(orderAssignmentCandidates([])).toEqual([]);
  });
});

describe('countBookingsByStaffForDate', () => {
  function stubDB(rows: Array<{ staff_id: string; n: number }>, capture?: (sql: string) => void) {
    return {
      prepare(sql: string) {
        capture?.(sql);
        return { bind() { return this; }, async all() { return { results: rows }; } };
      },
    } as unknown as D1Database;
  }

  test('返らなかったスタッフは 0 で埋める', async () => {
    const counts = await countBookingsByStaffForDate(stubDB([{ staff_id: 's1', n: 2 }]), ['s1', 's2'], '2026-05-09');
    expect(counts.get('s1')).toBe(2);
    expect(counts.get('s2')).toBe(0);
  });

  test('スタッフ 0 件ならクエリを投げない', async () => {
    let called = false;
    const counts = await countBookingsByStaffForDate(stubDB([], () => { called = true; }), [], '2026-05-09');
    expect(counts.size).toBe(0);
    expect(called).toBe(false);
  });

  test('JST の 1 日を UTC の範囲にして数える', async () => {
    let bound: unknown[] = [];
    const db = {
      prepare: () => ({
        bind(...args: unknown[]) { bound = args; return this; },
        async all() { return { results: [] }; },
      }),
    } as unknown as D1Database;
    await countBookingsByStaffForDate(db, ['s1'], '2026-05-09');
    expect(bound).toEqual(['["s1"]', '2026-05-08T15:00:00.000Z', '2026-05-09T15:00:00.000Z']);
  });

  test('枠を占有しないステータスは数えない', async () => {
    let sql = '';
    await countBookingsByStaffForDate(stubDB([], (s) => { sql = s; }), ['s1'], '2026-05-09');
    expect(sql).toContain("status IN ('requested','confirmed')");
  });
});

describe('claimFirstFreeStaff', () => {
  test('競合したら次の候補へ進む', async () => {
    expect(await claimFirstFreeStaff(['a', 'b', 'c'], async (id) => id === 'b')).toBe('b');
  });

  test('候補が多くても試す回数には上限がある', async () => {
    let attempts = 0;
    const ids = Array.from({ length: 50 }, (_, i) => `s${i}`);
    expect(await claimFirstFreeStaff(ids, async () => { attempts += 1; return false; })).toBeNull();
    expect(attempts).toBe(MAX_CLAIM_ATTEMPTS);
  });
});
