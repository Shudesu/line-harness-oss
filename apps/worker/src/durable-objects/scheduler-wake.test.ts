import { describe, expect, test } from 'vitest';
import {
  ceilMinute, decideNextWake, idleMaxMinutes, nextBoundary, shouldNudgeScheduler, DEFAULT_IDLE_MINUTES,
  NUDGE_GRACE_MS, recentlyNudged,
} from './scheduler-wake.js';

const T = (iso: string) => new Date(iso).getTime();

describe('idleMaxMinutes — 設定の読み方', () => {
  test('未設定は既定15分、0/off/1 は毎分（従来どおり）', () => {
    expect(idleMaxMinutes(undefined)).toBe(DEFAULT_IDLE_MINUTES);
    expect(idleMaxMinutes('')).toBe(DEFAULT_IDLE_MINUTES);
    expect(idleMaxMinutes('0')).toBe(1);
    expect(idleMaxMinutes('off')).toBe(1);
    expect(idleMaxMinutes('1')).toBe(1);
  });
  test('60 の約数の許可値だけ受け付け、それ以外は毎分に倒す', () => {
    for (const v of ['5', '10', '15', '20', '30']) expect(idleMaxMinutes(v)).toBe(Number(v));
    for (const v of ['7', '45', '60', 'abc', '-5']) expect(idleMaxMinutes(v)).toBe(1);
  });
});

describe('decideNextWake — 時刻を遅らせずに間隔をあける', () => {
  const now = T('2026-12-29T10:03:20Z');
  const nextMinute = T('2026-12-29T10:04:00Z');

  test('溜まりがあれば毎分', () => {
    expect(decideNextWake(now, { pendingNow: true, nextDueAt: null }, 15)).toBe(nextMinute);
  });
  test('照会できなかった（null）なら毎分', () => {
    expect(decideNextWake(now, null, 15)).toBe(nextMinute);
  });
  test('無効（1分）なら照会結果に関係なく毎分', () => {
    expect(decideNextWake(now, { pendingNow: false, nextDueAt: null }, 1)).toBe(nextMinute);
  });
  test('何も無ければ次の15分境界（UTC :00/:15/:30/:45）', () => {
    expect(decideNextWake(now, { pendingNow: false, nextDueAt: null }, 15)).toBe(T('2026-12-29T10:15:00Z'));
  });
  test('次の仕事が境界より前なら、その時刻を分に切り上げた時刻に起きる（毎分 tick と同じ時刻に拾う）', () => {
    expect(decideNextWake(now, { pendingNow: false, nextDueAt: T('2026-12-29T10:07:30Z') }, 15)).toBe(T('2026-12-29T10:08:00Z'));
    expect(decideNextWake(now, { pendingNow: false, nextDueAt: T('2026-12-29T10:07:00Z') }, 15)).toBe(T('2026-12-29T10:07:00Z'));
  });
  test('時刻を過ぎた仕事（取りこぼし・上限超え）が残っていれば次の分', () => {
    expect(decideNextWake(now, { pendingNow: false, nextDueAt: T('2026-12-29T09:00:00Z') }, 15)).toBe(nextMinute);
  });
  test('次の仕事が境界より後なら境界で起きる（境界でもう一度照会する）', () => {
    expect(decideNextWake(now, { pendingNow: false, nextDueAt: T('2026-12-29T11:00:00Z') }, 15)).toBe(T('2026-12-29T10:15:00Z'));
  });
  test('毎時0分・6時間ごとの保守 tick を必ず含む（どの間隔でも :00 に起きる）', () => {
    for (const m of [5, 10, 15, 20, 30]) {
      const w = decideNextWake(T('2026-12-29T11:59:10Z'), { pendingNow: false, nextDueAt: null }, m);
      expect(w).toBe(T('2026-12-29T12:00:00Z'));
    }
  });
  test('返す時刻は必ず次の分境界以上', () => {
    for (let i = 0; i < 200; i++) {
      const n = now + i * 7_919;
      const w = decideNextWake(n, { pendingNow: false, nextDueAt: n - 1 + i * 1000 }, 15);
      expect(w).toBeGreaterThanOrEqual(nextBoundary(n, 1));
    }
  });
  test('ceilMinute', () => {
    expect(ceilMinute(T('2026-12-29T10:00:00Z'))).toBe(T('2026-12-29T10:00:00Z'));
    expect(ceilMinute(T('2026-12-29T10:00:00.001Z'))).toBe(T('2026-12-29T10:01:00Z'));
  });
});

describe('shouldNudgeScheduler — 書き込みのあとだけ起こす', () => {
  test('POST/PUT/PATCH/DELETE は応答の status に関係なく起こす（保存後の読み戻しで 4xx/5xx を返す経路があるため）', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(shouldNudgeScheduler(m, '/api/broadcasts')).toBe(true);
    expect(shouldNudgeScheduler('POST', '/api/meet-consultations')).toBe(true);
  });
  test('OPTIONS は起こさない', () => {
    expect(shouldNudgeScheduler('OPTIONS', '/api/broadcasts')).toBe(false);
    expect(shouldNudgeScheduler('OPTIONS', '/t/abc')).toBe(false);
  });
  test('HEAD は GET と同じに扱う（Hono は HEAD で GET の処理を動かし、/t/ でもシナリオ登録が起きる）', () => {
    expect(shouldNudgeScheduler('HEAD', '/t/abc')).toBe(true);
    expect(shouldNudgeScheduler('head', '/r/ref1')).toBe(true);
    expect(shouldNudgeScheduler('HEAD', '/api/liff/webinars/launch')).toBe(true);
    expect(shouldNudgeScheduler('HEAD', '/api/broadcasts')).toBe(false);
  });
  test('LINE の webhook は自分で成功時に起こすので、二重に起こさない', () => {
    expect(shouldNudgeScheduler('POST', '/webhook')).toBe(false);
    // 外部連携の受け口は v1 の経路が自分では起こさないので、ここで起こす。
    expect(shouldNudgeScheduler('POST', '/api/webhooks/incoming/abc/receive')).toBe(true);
  });
  test('GET は読み取りとみなすが、仕事を作り得る入口（計測リンク・流入経路・LIFF ログイン戻り・LIFF の API）は起こす', () => {
    expect(shouldNudgeScheduler('GET', '/api/broadcasts')).toBe(false);
    expect(shouldNudgeScheduler('GET', '/t/abc')).toBe(true);
    expect(shouldNudgeScheduler('GET', '/r/ref1')).toBe(true);
    expect(shouldNudgeScheduler('GET', '/auth/callback')).toBe(true);
    expect(shouldNudgeScheduler('GET', '/api/liff/webinars/launch')).toBe(true); // 視聴でタグ→シナリオ登録
  });
});

describe('recentlyNudged — nudge の直後は延ばさない猶予', () => {
  const t0 = T('2026-12-29T10:03:20Z');
  test('2分未満は猶予内、2分ちょうど以降は猶予外', () => {
    expect(NUDGE_GRACE_MS).toBe(120_000);
    expect(recentlyNudged(t0, t0)).toBe(true);
    expect(recentlyNudged(t0, t0 + 119_999)).toBe(true);
    expect(recentlyNudged(t0, t0 + 120_000)).toBe(false);
  });
  test('記録が無い・読めない値は猶予なし', () => {
    expect(recentlyNudged(null, t0)).toBe(false);
    expect(recentlyNudged(undefined, t0)).toBe(false);
    expect(recentlyNudged(Number.NaN, t0)).toBe(false);
  });
});
