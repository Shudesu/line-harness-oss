import { afterEach, describe, expect, test } from 'vitest';
import { insertRow as insert, recordingDb as recording, setupProbeDb, type ProbeDb } from '../test-support/scheduler-probe-db.js';
import {
  INSIGHT_DELAY_MS, pendingInsightDue, probeQuiescence, QUIESCE_NEAR_MS, requestExpiry, requestExpirySql, STALE_MILEAGE_SCAN, staleMileageBacklog,
} from './scheduler-probe.js';

// 「この環境を休ませてよいか」の照会を、本物の初期スキーマ（packages/db/bootstrap.sql）に当てる。
const opened: ProbeDb[] = [];
afterEach(() => { for (const d of opened.splice(0)) d.sqlite.close(); });
const setup = () => setupProbeDb(opened);

const NOW = Date.parse('2026-12-29T10:03:20Z');
const DAY = 86_400_000;
const FAR = NOW + 35 * DAY;
const mileage = (s: ProbeDb, id: string, status: string, attempts: number, availableAt: string) =>
  insert(s, 'mileage_event_queue', {
    engagement_event_id: id, status, attempts, available_at: availableAt, created_at: availableAt, updated_at: availableAt,
  });
const friendMessage = (s: ProbeDb, id: string, sendAt: number) =>
  insert(s, 'friend_scheduled_messages', { id, status: 'pending', send_at: sendAt });

describe('probeQuiescence — 本物のスキーマで', () => {
  test('空の環境は、溜まりも次の仕事も無い', async () => {
    const s = setup();
    expect(await probeQuiescence(s.db, NOW, FAR)).toEqual({ pendingNow: false, nextDueAt: null });
  });

  test('6時間より前から残っているマイル（再試行が残っている）は「溜まりがある」', async () => {
    for (const [status, at] of [['pending', '2026-12-28T10:00:00.000+09:00'], ['failed', '2026-12-20 01:00:00']] as const) {
      const s = setup();
      mileage(s, 'old', status, 2, at);
      expect(await probeQuiescence(s.db, NOW, FAR), status).toEqual({ pendingNow: true, nextDueAt: null });
    }
  });

  test('再試行を使い切った古いマイル・処理済み・旧形式の保留行だけなら、溜まりとはみなさない', async () => {
    const s = setup();
    mileage(s, 'dead', 'failed', 5, '2026-12-20 01:00:00');
    mileage(s, 'done', 'processed', 0, '2026-12-20 01:00:00');
    mileage(s, 'hold', 'pending', 0, '9999-12-31T23:59:59');
    expect(await staleMileageBacklog(s.db, NOW)).toBe(false);
    expect(await probeQuiescence(s.db, NOW, FAR)).toEqual({ pendingNow: false, nextDueAt: null });
  });

  test('使い切った古い行が見切れないほど残っているときは「ある」と答える（休ませない側）。読むのは上限まで', async () => {
    const s = setup();
    for (let i = 0; i <= STALE_MILEAGE_SCAN; i += 1) mileage(s, `dead-${i}`, 'failed', 5, '2026-12-20 01:00:00');
    expect(await staleMileageBacklog(s.db, NOW)).toBe(true);
    const plan = (s.sqlite.prepare(`EXPLAIN QUERY PLAN SELECT attempts FROM mileage_event_queue
      WHERE status IN ('pending','failed') AND available_at < ? LIMIT 501`).all('2026-12-29 04:03:20') as Array<{ detail: string }>)
      .map((p) => p.detail).join('\n');
    expect(plan).toContain('idx_mileage_event_queue_due (status=? AND available_at<?)');
  });

  test('マイルの表が無い古い形の環境でも失敗しない', async () => {
    const s = setup();
    s.sqlite.exec('DROP TABLE mileage_event_queue;');
    expect(await staleMileageBacklog(s.db, NOW)).toBe(false);
  });

  test('15分以内に仕事があれば、近い照会だけで答えて先は見ない', async () => {
    const s = setup();
    friendMessage(s, 'soon', NOW + 5 * 60_000);
    friendMessage(s, 'later', NOW + 3 * DAY);
    const r = recording(s);
    expect(await probeQuiescence(r.db, NOW, FAR)).toEqual({ pendingNow: false, nextDueAt: NOW + 5 * 60_000 });
    // 先（35日後）まで見る照会は1本も流れていない。
    expect(r.queries.some((q) => q.params.includes(FAR))).toBe(false);
    expect(r.queries.some((q) => q.params.includes(NOW + QUIESCE_NEAR_MS))).toBe(true);
  });

  test('近くに何も無いときだけ先を見て、次の仕事の時刻を答える。見る範囲より先の仕事は答えない', async () => {
    const s = setup();
    friendMessage(s, 'later', NOW + 3 * DAY);
    friendMessage(s, 'beyond', NOW + 60 * DAY);
    expect(await probeQuiescence(s.db, NOW, FAR)).toEqual({ pendingNow: false, nextDueAt: NOW + 3 * DAY });
    const only = setup();
    friendMessage(only, 'beyond', NOW + 60 * DAY);
    expect(await probeQuiescence(only.db, NOW, FAR)).toEqual({ pendingNow: false, nextDueAt: null });
  });

  test('15分より先のトークン更新の時刻だけで答えを決めない。その手前の予約を見落とさない', async () => {
    const s = setup();
    // トークンの期限は30日後（更新の時刻は15分より先・3日後より後）。予約は3日後。
    insert(s, 'line_accounts', { id: 'acct', is_active: 1, token_expires_at: new Date(NOW + 30 * DAY).toISOString(), updated_at: '2026-12-01T00:00:00.000Z' });
    const tokenOnly = await probeQuiescence(s.db, NOW, FAR);
    expect(tokenOnly.pendingNow).toBe(false);
    expect(tokenOnly.nextDueAt).toBeGreaterThan(NOW + 3 * DAY);
    friendMessage(s, 'later', NOW + 3 * DAY);
    expect(await probeQuiescence(s.db, NOW, FAR)).toEqual({ pendingNow: false, nextDueAt: NOW + 3 * DAY });
  });

  test('承認待ちの予約: 期限（申し込みから24時間）が次の仕事になる。過ぎていれば溜まりがある', async () => {
    const at = (ms: number) => new Date(ms).toISOString();
    for (const table of ['bookings', 'event_bookings'] as const) {
      const waiting = setup();
      insert(waiting, 'line_accounts', { id: 'fx-line_account_id', is_active: 0 });
      insert(waiting, table, { id: 'r1', status: 'requested', requested_at: at(NOW - 3_600_000) });
      insert(waiting, table, { id: 'r2', status: 'requested', requested_at: at(NOW - 60_000) });
      insert(waiting, table, { id: 'done', status: 'confirmed', requested_at: at(NOW - 40 * DAY) });
      expect(await requestExpiry(waiting.db, NOW), table).toEqual({ pendingNow: false, nextDueAt: NOW + 23 * 3_600_000 });
      expect(await probeQuiescence(waiting.db, NOW, FAR), table).toEqual({ pendingNow: false, nextDueAt: NOW + 23 * 3_600_000 });
      // もっと早い仕事があれば、そちらを答える。
      friendMessage(waiting, 'sooner', NOW + 2 * 3_600_000);
      expect(await probeQuiescence(waiting.db, NOW, FAR), table).toEqual({ pendingNow: false, nextDueAt: NOW + 2 * 3_600_000 });

      const overdue = setup();
      insert(overdue, 'line_accounts', { id: 'fx-line_account_id', is_active: 0 });
      insert(overdue, table, { id: 'old', status: 'requested', requested_at: at(NOW - 25 * 3_600_000) });
      expect(await probeQuiescence(overdue.db, NOW, FAR), table).toEqual({ pendingNow: true, nextDueAt: null });

      const unreadable = setup();
      insert(unreadable, 'line_accounts', { id: 'fx-line_account_id', is_active: 0 });
      insert(unreadable, table, { id: 'odd', status: 'requested', requested_at: 'zz-not-a-time' });
      expect(await probeQuiescence(unreadable.db, NOW, FAR), table).toEqual({ pendingNow: true, nextDueAt: null });
    }
  });

  test('承認待ちが無ければ、予約の表を読んでも答えは変わらない。表が無い古い形の環境でも失敗しない', async () => {
    const s = setup();
    insert(s, 'bookings', { id: 'b', status: 'confirmed', requested_at: '2026-12-01T00:00:00.000Z' });
    expect(await requestExpiry(s.db, NOW)).toEqual({ pendingNow: false, nextDueAt: null });
    s.sqlite.exec('DROP TABLE event_bookings; DROP TABLE bookings;');
    expect(await requestExpiry(s.db, NOW)).toEqual({ pendingNow: false, nextDueAt: null });
    expect(await probeQuiescence(s.db, NOW, FAR)).toEqual({ pendingNow: false, nextDueAt: null });
  });

  test('承認待ちの照会は、アカウントと状態の索引で引く（済んだ予約の履歴を全部読まない）', () => {
    const s = setup();
    for (const table of ['bookings', 'event_bookings'] as const) {
      const plan = (s.sqlite.prepare(`EXPLAIN QUERY PLAN ${requestExpirySql(table)}`).all() as { detail: string }[]).map((r) => r.detail).join(' | ');
      expect(plan, table).toMatch(new RegExp(`SEARCH ${table} USING (COVERING )?INDEX idx_${table}_account_status`));
      expect(plan, table).not.toMatch(new RegExp(`SCAN ${table}\\b`));
    }
  });

  test('一斉配信の結果を取りに行く時刻（送ってから3日）を次の仕事に入れる。もうたっていれば今。古すぎる未取得・取得済みは数えない', async () => {
    const jstText = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 23);
    const sent = (s: ProbeDb, id: string, sentAtMs: number | null, status = 'pending') => {
      insert(s, 'broadcasts', { id, status: 'sent', sent_at: sentAtMs === null ? null : jstText(sentAtMs) });
      insert(s, 'broadcast_insights', { id: `i-${id}`, broadcast_id: id, status });
    };
    const soon = setup();
    sent(soon, 'b1', NOW - DAY);
    sent(soon, 'b2', NOW - 2 * 3_600_000);
    expect(await pendingInsightDue(soon.db, NOW, 35 * DAY)).toBe(NOW - DAY + INSIGHT_DELAY_MS);
    expect(await probeQuiescence(soon.db, NOW, FAR)).toEqual({ pendingNow: false, nextDueAt: NOW + 2 * DAY });

    const ready = setup();
    sent(ready, 'b1', NOW - 5 * DAY);
    expect(await probeQuiescence(ready.db, NOW, FAR)).toEqual({ pendingNow: false, nextDueAt: NOW });

    const none = setup();
    sent(none, 'old', NOW - 40 * DAY);
    sent(none, 'done', NOW - DAY, 'ready');
    sent(none, 'failed', NOW - DAY, 'failed');
    sent(none, 'unsent', null);
    expect(await pendingInsightDue(none.db, NOW, 35 * DAY)).toBeNull();
    expect(await probeQuiescence(none.db, NOW, FAR)).toEqual({ pendingNow: false, nextDueAt: null });
    none.sqlite.exec('DROP TABLE broadcast_insights;');
    expect(await pendingInsightDue(none.db, NOW, 35 * DAY)).toBeNull();
  });
});
