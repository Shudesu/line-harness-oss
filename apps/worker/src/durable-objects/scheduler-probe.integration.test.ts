import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  CLAIMS_DDL, insertRow as insert, recordingDb as recording, setupProbeDb, type ProbeDb,
} from '../test-support/scheduler-probe-db.js';
import { IDLE_SWITCH_ACCOUNT, IDLE_SWITCH_KEY, probeSchedulerWork, SCHEDULER_PROBES } from './scheduler-probe.js';
import { decideNextWake, decideWakeWithSwitch, nextBoundary } from './scheduler-wake.js';
import { runSchedulerTick } from './tenant-scheduler.js';

// 本物の初期スキーマ（packages/db/bootstrap.sql）に照会を当てる。列名・索引名の
// 取り違えはここで落ちる（本番では照会失敗＝毎分起床に倒れるだけで、遅れはしないが節約も消える）。
// 照会の処理量（SQLite VM 命令数）の測定は非公開の scheduler-probe.cost.test.ts にある。
const opened: ProbeDb[] = [];
afterEach(() => { for (const d of opened.splice(0)) d.sqlite.close(); });
const setup = () => setupProbeDb(opened);

const NOW = Date.parse('2026-12-29T10:03:20Z');
const HORIZON = nextBoundary(NOW, 15); // 10:15
const wake = async (s: ReturnType<typeof setup>) =>
  decideNextWake(NOW, await probeSchedulerWork(s.db, NOW, HORIZON), 15);

describe('scheduler-probe — 本物のスキーマで', () => {
  test('すべての照会が空の環境で失敗せずに動き、15分境界まで眠る', async () => {
    const s = setup();
    for (const [name, probe] of Object.entries(SCHEDULER_PROBES)) {
      // 旧形式マイルの記録表は移行した環境にしか無く、受信控えの表はこの版の初期スキーマに無い
      // （どちらも無ければ照会ごと無視される）。
      if (name === 'legacyMileage' || name === 'pendingInbound') await expect(probe(s.db, NOW, HORIZON), name).rejects.toThrow(/no such table/);
      else await expect(probe(s.db, NOW, HORIZON), name).resolves.toBeDefined();
    }
    expect(await probeSchedulerWork(s.db, NOW, HORIZON)).toEqual({ pendingNow: false, nextDueAt: null });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:15:00Z'));
  });

  test('表が無い古いスキーマでも、その照会だけ無視する', async () => {
    const s = setup();
    s.sqlite.exec('DROP TABLE x_gate_outbox; DROP TABLE webinar_followup_configs;');
    expect(await probeSchedulerWork(s.db, NOW, HORIZON)).toEqual({ pendingNow: false, nextDueAt: null });
  });

  test('表が無い以外の失敗は投げる（呼び出し側が毎分起床に倒す）', async () => {
    const s = setup();
    s.sqlite.exec('DROP INDEX idx_scenarios_due_epoch;');
    await expect(probeSchedulerWork(s.db, NOW, HORIZON)).rejects.toThrow();
  });

  describe('DB の「眠らない」スイッチ（account_settings の1行）', () => {
    const setSwitch = (s: ReturnType<typeof setup>, value: string) => s.sqlite.prepare(
      `INSERT INTO account_settings (id, line_account_id, key, value)
       VALUES ('global:scheduler_idle_max_minutes', ?, ?, ?)
       ON CONFLICT(line_account_id, key) DO UPDATE SET value = excluded.value`).run(IDLE_SWITCH_ACCOUNT, IDLE_SWITCH_KEY, value);
    const clearSwitch = (s: ReturnType<typeof setup>) => s.sqlite.prepare(
      `DELETE FROM account_settings WHERE line_account_id = ? AND key = ?`).run(IDLE_SWITCH_ACCOUNT, IDLE_SWITCH_KEY);
    // tenant-scheduler.ts の plan と同じ組み立て（環境変数の上限 envMinutes で horizon を引く）。
    const wakeWith = async (s: ReturnType<typeof setup>, envMinutes = 15) => {
      const probe = await probeSchedulerWork(s.db, NOW, nextBoundary(NOW, envMinutes));
      return decideWakeWithSwitch(NOW, probe, envMinutes);
    };
    const nextMinute = nextBoundary(NOW, 1);

    test('印を入れると毎分に戻り、消すとまた眠る', async () => {
      const s = setup();
      expect(await wakeWith(s)).toBe(HORIZON);
      setSwitch(s, '0');
      expect(await wakeWith(s)).toBe(nextMinute);
      clearSwitch(s);
      expect(await wakeWith(s)).toBe(HORIZON);
    });

    test.each(['0', 'off', '1', '', ' ', 'true', '15分', '-5', '7', '1e1', '{"minutes":15}'])('値 %j は毎分', async (value) => {
      const s = setup();
      setSwitch(s, value);
      expect(await wakeWith(s)).toBe(nextMinute);
    });

    test('許された分は上限を縮めるだけ（環境変数より長くはしない）', async () => {
      const s = setup();
      setSwitch(s, '5');
      expect(await wakeWith(s)).toBe(Date.parse('2026-12-29T10:05:00Z'));
      setSwitch(s, '30');
      expect(await wakeWith(s)).toBe(HORIZON); // 環境変数（15分）の方が短い
    });

    test('印で上限を縮めても、照会した範囲より先には眠らない（境界がずれる組み合わせ）', async () => {
      // 上限15分・印10分・10:11。10分の境界は 10:20 だが、照会は 10:15 までしか見ていない。
      const now = Date.parse('2026-12-29T10:11:20Z');
      const s = setup();
      setSwitch(s, '10');
      insert(s, 'friend_scheduled_messages', { id: 'm1', friend_id: 'f1', status: 'pending', send_at: Date.parse('2026-12-29T10:16:00Z') });
      const probe = await probeSchedulerWork(s.db, now, nextBoundary(now, 15));
      expect(probe.nextDueAt).toBeNull(); // 10:16 の予約は範囲の外
      expect(decideWakeWithSwitch(now, probe, 15)).toBe(Date.parse('2026-12-29T10:15:00Z'));
      // 10:15 に起きれば、10:16 の予約は次の照会に入る。
      const at1015 = Date.parse('2026-12-29T10:15:01Z');
      expect(decideWakeWithSwitch(at1015, await probeSchedulerWork(s.db, at1015, nextBoundary(at1015, 15)), 15)).toBe(Date.parse('2026-12-29T10:16:00Z'));
    });

    test('ほかの行（別のアカウント・別の key）は印にならない', async () => {
      const s = setup();
      insert(s, 'account_settings', { id: 'x1', line_account_id: 'a1', key: IDLE_SWITCH_KEY, value: '0' });
      insert(s, 'account_settings', { id: 'x2', line_account_id: IDLE_SWITCH_ACCOUNT, key: 'inbound_cutover_at', value: '0' });
      expect(await wakeWith(s)).toBe(HORIZON);
    });

    test('印が毎分なら、残りの照会は流さない（最初の1本だけ）。照会の本数は印が無いときと同じ', async () => {
      const s = setup();
      const before = recording(s);
      await probeSchedulerWork(before.db, NOW, HORIZON);
      setSwitch(s, '0');
      const r = recording(s);
      expect(await probeSchedulerWork(r.db, NOW, HORIZON)).toEqual({ pendingNow: true, nextDueAt: null, idleSwitchMinutes: 1 });
      expect(r.queries).toHaveLength(1);
      clearSwitch(s);
      const after = recording(s);
      await probeSchedulerWork(after.db, NOW, HORIZON);
      expect(after.queries.length).toBe(before.queries.length);
      // 相乗りした1本は、設定の表を UNIQUE(line_account_id, key) の索引で引く（全走査しない）。
      const plan = (s.sqlite.prepare(`EXPLAIN QUERY PLAN ${r.queries[0].sql}`).all(...r.queries[0].params) as Array<{ detail: string }>).map((p) => p.detail);
      expect(plan.some((d) => /SEARCH account_settings USING (COVERING )?INDEX \S+ \(line_account_id=\? AND key=\?\)/.test(d)), plan.join('\n')).toBe(true);
      expect(plan.filter((d) => /^SCAN account_settings/.test(d))).toEqual([]);
    });

    test('追客の表が無い古い形でも印は読める', async () => {
      const s = setup();
      s.sqlite.exec('DROP TABLE webinar_followup_configs;');
      expect(await wakeWith(s)).toBe(HORIZON);
      setSwitch(s, '0');
      expect(await wakeWith(s)).toBe(nextMinute);
    });

    test.each([
      ['設定の表が無い', 'DROP TABLE account_settings'],
      ['設定の表も追客の表も無い', 'DROP TABLE account_settings; DROP TABLE webinar_followup_configs'],
      ['設定の表の列が無い', 'ALTER TABLE account_settings RENAME COLUMN value TO value_old'],
    ])('印を読めない（%s）: 照会は失敗し、スケジューラは毎分のまま', async (_label, ddl) => {
      const s = setup();
      s.sqlite.exec(ddl);
      await expect(probeSchedulerWork(s.db, NOW, HORIZON)).rejects.toThrow(/idle switch could not be read/);
      let alarm: number | null = null;
      const storage = { getAlarm: async () => alarm, setAlarm: async (t: number | Date) => { alarm = Number(t); } };
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      await runSchedulerTick(storage, async () => {}, new Date(NOW), {
        plan: async () => wakeWith(s), stillQuiet: () => true,
      });
      expect(err).toHaveBeenCalled();
      err.mockRestore();
      expect(alarm).toBe(nextMinute);
    });
  });

  // クラウド版には、列や索引が今の初期スキーマより古い形のままの環境がある。
  // 照会がそこで失敗したとき、眠らずに毎分のままになることを tick まで通して確かめる。
  test.each([
    ['列が無い', 'ALTER TABLE webinar_registrations RENAME COLUMN notified_at TO notified_at_old'],
    ['マイルの列が無い', 'ALTER TABLE mileage_event_queue RENAME COLUMN attempts TO attempts_old'],
    ['索引が無い', 'DROP INDEX idx_scenarios_due_epoch'],
  ])('古い形のデータベース（%s）: 照会は失敗し、スケジューラは毎分のまま', async (_label, ddl) => {
    const s = setup();
    s.sqlite.exec(ddl);
    await expect(probeSchedulerWork(s.db, NOW, HORIZON)).rejects.toThrow(/no such (column|index)/);
    let alarm: number | null = null;
    const storage = { getAlarm: async () => alarm, setAlarm: async (t: number | Date) => { alarm = Number(t); } };
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runSchedulerTick(storage, async () => {}, new Date(NOW), {
      plan: async (now) => decideNextWake(now.getTime(), await probeSchedulerWork(s.db, now.getTime(), HORIZON), 15),
      stillQuiet: () => true,
    });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    expect(alarm).toBe(nextBoundary(NOW, 1));
  });

  test('予約配信: 10:07:30 の予約なら 10:08 に起きる（毎分 tick と同じ分）', async () => {
    const s = setup();
    insert(s, 'broadcasts', { id: 'b1', status: 'scheduled', scheduled_at: '2026-12-29T19:07:30+09:00' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:08:00Z'));
  });

  test('シナリオ: 次のステップ時刻に起きる。止めたシナリオの行では起きない', async () => {
    const s = setup();
    insert(s, 'scenarios', { id: 'sc1', is_active: 1 });
    insert(s, 'scenarios', { id: 'sc2', is_active: 0 });
    insert(s, 'friend_scenarios', { id: 'fs1', friend_id: 'f1', scenario_id: 'sc1', status: 'active', next_delivery_at: '2026-12-29T10:09:00Z' });
    insert(s, 'friend_scenarios', { id: 'fs2', friend_id: 'f2', scenario_id: 'sc2', status: 'active', next_delivery_at: '2026-12-29T10:04:00Z' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:09:00Z'));
  });

  test('配信中（sending）の一斉配信・受信の未処理があれば毎分のまま', async () => {
    const s = setup();
    insert(s, 'broadcasts', { id: 'b2', status: 'sending' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:04:00Z'));
  });

  test('友だち1人宛て予約（epoch ms）', async () => {
    const s = setup();
    insert(s, 'friend_scheduled_messages', { id: 'm1', friend_id: 'f1', content: 'x', send_at: Date.parse('2026-12-29T10:11:00Z'), status: 'pending' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:11:00Z'));
  });

  test('予約リマインダ: 開始を過ぎた予約の pending では起きない（永久 pending に張り付かない）', async () => {
    const s = setup();
    insert(s, 'bookings', { id: 'bk1', status: 'confirmed', starts_at: '2026-12-29T09:00:00.000Z' });
    insert(s, 'booking_reminders', { id: 'r1', booking_id: 'bk1', status: 'pending', scheduled_at: '2026-12-29T08:00:00.000Z' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:15:00Z'));
    insert(s, 'bookings', { id: 'bk2', status: 'confirmed', starts_at: '2026-12-29T11:00:00.000Z' });
    insert(s, 'booking_reminders', { id: 'r2', booking_id: 'bk2', status: 'pending', scheduled_at: '2026-12-29T10:06:00.000Z' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:06:00Z'));
  });

  test('ウェビナー開始5分前の通知', async () => {
    const s = setup();
    insert(s, 'webinars', { id: 'w1', status: 'active', duration_seconds: 3600 });
    insert(s, 'webinar_registrations', { id: 'wr1', webinar_id: 'w1', session_start_at: Date.parse('2026-12-29T10:14:00Z') / 1000 });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:09:00Z'));
  });

  test('ウェビナー追客が有効な環境は毎分のまま（時刻を列から出せないため）', async () => {
    const s = setup();
    insert(s, 'webinar_followup_configs', { webinar_id: 'w1', is_active: 1 });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:04:00Z'));
  });

  test('リマインダ: 基準日＋ステップのずらし分で起きる。配信済みのステップでは起きない', async () => {
    const s = setup();
    insert(s, 'reminders', { id: 'rm1', is_active: 1 });
    insert(s, 'reminder_steps', { id: 'st1', reminder_id: 'rm1', offset_minutes: -60 });
    insert(s, 'friend_reminders', { id: 'fr1', reminder_id: 'rm1', friend_id: 'f1', status: 'active', target_date: '2026-12-29T11:12:00Z' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:12:00Z'));
    insert(s, 'friend_reminder_deliveries', { id: 'd1', friend_reminder_id: 'fr1', reminder_step_id: 'st1' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:15:00Z'));
  });

  test('リマインダ: SQLite では読めず JS では読める基準日も、JS の時刻で起きる', async () => {
    const s = setup();
    insert(s, 'reminders', { id: 'rm1', is_active: 1 });
    insert(s, 'reminder_steps', { id: 'st1', reminder_id: 'rm1', offset_minutes: -60 });
    insert(s, 'friend_reminders', { id: 'fr1', reminder_id: 'rm1', friend_id: 'f1', status: 'active', target_date: '2026-12-29T11:07:00+0000' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:07:00Z'));
    insert(s, 'friend_reminder_deliveries', { id: 'd1', friend_reminder_id: 'fr1', reminder_step_id: 'st1' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:15:00Z'));
  });

  test('トークン: 期限の分からない有効アカウントは今すぐ扱い（毎分）、期限が先なら眠る', async () => {
    const s = setup();
    insert(s, 'line_accounts', { id: 'a1', is_active: 1, token_expires_at: '2027-01-29T10:00:00.000+09:00' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:15:00Z'));
    insert(s, 'line_accounts', { id: 'a2', is_active: 1, token_expires_at: null });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:04:00Z'));
  });

  test('予約配信: SQLite では読めず JS では読める書式も、従来どおり JS の時刻で起きる', async () => {
    const s = setup();
    insert(s, 'broadcasts', { id: 'b4', status: 'scheduled', scheduled_at: 'Tue, 29 Dec 2026 10:05:00 GMT' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:05:00Z'));
    // 期限の来た予約があれば1本目（LIMIT 1）で次の分に決まる。
    insert(s, 'broadcasts', { id: 'b5', status: 'scheduled', scheduled_at: '2026-12-29T09:00:00Z' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:04:00Z'));
  });

  test('トークン: 失敗後の待ちがあるアカウントは待ちの時刻に起きる（早道で決まらなければ従来の判定）', async () => {
    const s = setup();
    insert(s, 'line_accounts', { id: 'a3', is_active: 1, token_expires_at: null, updated_at: 'rev1' });
    insert(s, 'account_settings', { id: 'st1', line_account_id: 'a3', key: 'line_token_refresh_retry',
      value: JSON.stringify({ nextAt: Date.parse('2026-12-29T10:10:00Z'), revision: 'rev1' }) });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:10:00Z'));
    insert(s, 'line_accounts', { id: 'a4', is_active: 1, token_expires_at: '2027-01-05T10:03:30Z' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:04:00Z'));
  });

  test('期限の来た行があっても、未来の行と一緒に正しく次の分に起きる（1:1予約・X 連動・リマインダ）', async () => {
    const s = setup();
    insert(s, 'friend_scheduled_messages', { id: 'm2', friend_id: 'f1', content: 'x', send_at: NOW - 600_000, status: 'pending' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:04:00Z'));
    s.sqlite.exec('DELETE FROM friend_scheduled_messages');
    insert(s, 'x_gate_outbox', { id: 'x2', gate_id: 'g', friend_id: 'f', type: 't', source_id: 's', payload: '{}', next_at: Date.parse('2026-12-29T10:12:00Z'), status: 'pending' });
    expect(decideNextWake(NOW, await probeSchedulerWork(s.db, NOW, HORIZON, { xGateConfigured: true }), 15)).toBe(Date.parse('2026-12-29T10:12:00Z'));
    insert(s, 'x_gate_outbox', { id: 'x3', gate_id: 'g', friend_id: 'f', type: 't', source_id: 's2', payload: '{}', next_at: NOW - 1000, status: 'pending' });
    expect(decideNextWake(NOW, await probeSchedulerWork(s.db, NOW, HORIZON, { xGateConfigured: true }), 15)).toBe(Date.parse('2026-12-29T10:04:00Z'));
    s.sqlite.exec('DELETE FROM x_gate_outbox');
    insert(s, 'reminders', { id: 'rm2', is_active: 1 });
    insert(s, 'reminder_steps', { id: 'st2', reminder_id: 'rm2', offset_minutes: 0 });
    insert(s, 'friend_reminders', { id: 'fr2', reminder_id: 'rm2', friend_id: 'f1', status: 'active', target_date: '2026-12-29T09:00:00Z' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:04:00Z'));
  });

  test('溜まり: 表が1つ無くても、ほかの表の溜まりは見落とさない', async () => {
    const s = setup();
    s.sqlite.exec('DROP TABLE mileage_event_queue;');
    insert(s, 'broadcasts', { id: 'b3', status: 'sending' });
    expect(await probeSchedulerWork(s.db, NOW, HORIZON)).toEqual({ pendingNow: true, nextDueAt: null });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:04:00Z'));
  });

  test('イベント予約・Meet 相談のリマインダ: 開始前のものの時刻に起きる', async () => {
    const s = setup();
    insert(s, 'event_slots', { id: 'sl1', starts_at: '2026-12-29T12:00:00.000Z' });
    insert(s, 'event_bookings', { id: 'eb1', slot_id: 'sl1', status: 'confirmed' });
    insert(s, 'event_booking_reminders', { id: 'er1', booking_id: 'eb1', status: 'pending', scheduled_at: '2026-12-29T10:10:00.000Z' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:10:00Z'));
    insert(s, 'line_accounts', { id: 'a1', is_active: 1, token_expires_at: '2027-12-29T00:00:00.000Z' });
    insert(s, 'friends', { id: 'f1', line_account_id: 'a1', is_following: 1 });
    insert(s, 'meet_consultations', { id: 'mc1', friend_id: 'f1', status: 'confirmed', starts_at: '2026-12-29T11:00:00.000Z' });
    insert(s, 'meet_consultation_reminders', { id: 'mr1', consultation_id: 'mc1', status: 'failed', retry_count: 1, scheduled_at: '2026-12-29T10:05:30.000Z' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:06:00Z'));
    // 送信をあきらめた行（retry_count 3）では起きない（実ジョブも拾わない）。
    s.sqlite.exec(`UPDATE meet_consultation_reminders SET retry_count = 3`);
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:10:00Z'));
  });

  test('Meet 相談のリマインダ: 送れない相手の行では起きない（ブロック・停止中のアカウント・取り消し済みの予約）', async () => {
    const s = setup();
    const bookingId = '11111111-2222-3333-4444-555555555555';
    const eventId = bookingId.replaceAll('-', '');
    insert(s, 'line_accounts', { id: 'a1', is_active: 1, token_expires_at: '2027-12-29T00:00:00.000Z' });
    insert(s, 'friends', { id: 'f1', line_account_id: 'a1', is_following: 1 });
    insert(s, 'bookings', { id: bookingId, external_event_id: eventId, status: 'confirmed', starts_at: '2026-12-29T11:00:00.000Z' });
    insert(s, 'meet_consultations', { id: 'mc1', friend_id: 'f1', external_event_id: eventId, status: 'confirmed', starts_at: '2026-12-29T11:00:00.000Z' });
    insert(s, 'meet_consultation_reminders', { id: 'mr1', consultation_id: 'mc1', status: 'pending', retry_count: 0, scheduled_at: '2026-12-29T10:00:00.000Z' });
    const nextMinute = Date.parse('2026-12-29T10:04:00Z');
    expect(await wake(s)).toBe(nextMinute); // 送れるので次の分に起きる
    for (const [off, on] of [
      [`UPDATE friends SET is_following = 0`, `UPDATE friends SET is_following = 1`],
      [`UPDATE line_accounts SET is_active = 0`, `UPDATE line_accounts SET is_active = 1`],
      [`UPDATE bookings SET status = 'cancelled'`, `UPDATE bookings SET status = 'confirmed'`],
    ]) {
      s.sqlite.exec(off);
      expect(await wake(s), off).toBe(HORIZON);
      s.sqlite.exec(on);
      expect(await wake(s), on).toBe(nextMinute);
    }
  });

  test('リマインダ: 文字列比較で既に時刻を過ぎている行（実ジョブが今拾う行）は次の分に起きる', async () => {
    const s = setup();
    insert(s, 'bookings', { id: 'bk3', status: 'confirmed', starts_at: '2026-12-29T11:00:00.000Z' });
    // 実ジョブは r.scheduled_at <= now の文字列比較で拾う。区切りが空白の行は文字列では
    // 「もう過ぎた」側なので、julianday（10:10）ではなく今すぐ扱いにする。
    insert(s, 'booking_reminders', { id: 'r3', booking_id: 'bk3', status: 'pending', scheduled_at: '2026-12-29 10:10:00' });
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:04:00Z'));
  });

  test('予約リマインダ3本の照会は (status, scheduled_at) の索引で範囲検索する（未来の予約を全部なめない）', async () => {
    const s = setup();
    const captured: Array<{ sql: string; binds: unknown[] }> = [];
    const spy = {
      prepare: (sql: string) => ({
        bind: (...binds: unknown[]) => {
          captured.push({ sql, binds });
          return { first: async () => null, all: async () => ({ results: [] }) };
        },
      }),
    } as unknown as D1Database;
    const expected: Record<string, string> = {
      bookingReminders: 'idx_reminders_status_scheduled',
      eventReminders: 'idx_event_booking_reminders_status_scheduled',
      meetReminders: 'idx_meet_consultation_reminders_due',
    };
    for (const [name, index] of Object.entries(expected)) {
      captured.length = 0;
      await SCHEDULER_PROBES[name](spy, NOW, HORIZON);
      // 1本目（期限の来た行が1件でもあるか）＋2本目（今より後〜horizon の最小）。
      expect(captured, name).toHaveLength(2);
      const plans = captured.map((c) => (s.sqlite.prepare(`EXPLAIN QUERY PLAN ${c.sql}`).all(...c.binds as string[]) as Array<{ detail: string }>)
        .map((p) => p.detail).join('\n'));
      expect(plans[0], name).toContain(`SEARCH r USING INDEX ${index} (status=? AND scheduled_at<?)`);
      // 2本目は下限（今）もある範囲検索。期限の来た行は範囲の外なので、何件溜まっても読まない。
      expect(plans[1], name).toContain(`SEARCH r USING INDEX ${index} (status=? AND scheduled_at>? AND scheduled_at<?)`);
    }
  });
});

describe('scheduler-probe — マイル（5分ごとの tick でだけ処理される）', () => {
  const mileage = (s: ReturnType<typeof setup>, id: string, status: string, attempts: number, availableAt: string) =>
    insert(s, 'mileage_event_queue', {
      engagement_event_id: id, status, attempts, available_at: availableAt, created_at: availableAt, updated_at: availableAt,
    });

  test('今すぐの行（登録時の JST 表記）は、毎分ではなく次の5分境界に起きる', async () => {
    const s = setup();
    mileage(s, 'q1', 'pending', 0, '2026-12-29T19:03:00.000+09:00'); // 10:03Z
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:05:00Z'));
  });

  test('再試行待ち（datetime() の UTC 空白区切り）は、その時刻のあとの5分境界に起きる', async () => {
    const s = setup();
    mileage(s, 'q2', 'failed', 2, '2026-12-29 10:12:00');
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:15:00Z'));
    mileage(s, 'q3', 'failed', 1, '2026-12-29 10:07:00');
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:10:00Z'));
  });

  test('再試行を使い切った行・処理済みの行・horizon より先の行（文字列では範囲内でも）では起きない', async () => {
    const s = setup();
    mileage(s, 'dead', 'failed', 5, '2026-12-29 10:00:00');
    mileage(s, 'done', 'processed', 1, '2026-12-29T19:00:00.000+09:00');
    // UTC 空白区切りの 18:00Z は文字列では上限（JST 19:15）より小さいが、時刻は horizon より先。
    mileage(s, 'late', 'failed', 1, '2026-12-29 18:00:00');
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:15:00Z'));
  });

  test('処理中のまま残った行は、次の5分境界（実ジョブが10分たった行を戻す tick）に起きる', async () => {
    const s = setup();
    mileage(s, 'stuck', 'processing', 1, '2026-12-29T19:00:00.000+09:00');
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:05:00Z'));
  });

  test('旧形式の保留行は、移行時の記録表に行があるときだけ（実ジョブと同じ）次の5分境界に起きる', async () => {
    const s = setup();
    mileage(s, 'legacy', 'pending', 0, '9999-12-31T23:59:59');
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:15:00Z'));
    s.sqlite.exec(CLAIMS_DDL);
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:15:00Z'));
    s.sqlite.exec(`INSERT INTO _line_harness_legacy_mileage_claims VALUES ('legacy','m','r','{}')`);
    expect(await wake(s)).toBe(Date.parse('2026-12-29T10:05:00Z'));
  });
});

describe('scheduler-probe — 読み取りを増やさない', () => {
  test('すべての照会を EXPLAIN QUERY PLAN で確かめる（表の全走査なし。マイルは available_at の範囲検索）', async () => {
    const s = setup();
    s.sqlite.exec(CLAIMS_DDL);
    const plans: Record<string, string> = {};
    for (const [name, probe] of Object.entries(SCHEDULER_PROBES)) {
      if (name === 'pendingInbound') continue; // この版の初期スキーマに表が無い
      const r = recording(s);
      await probe(r.db, NOW, HORIZON, { xGateConfigured: true });
      expect(r.queries.length, name).toBeGreaterThan(0);
      plans[name] = r.queries.map((q) => (s.sqlite.prepare(`EXPLAIN QUERY PLAN ${q.sql}`)
        .all(...q.params as string[]) as Array<{ detail: string }>).map((p) => p.detail).join('\n')).join('\n');
    }
    for (const [name, plan] of Object.entries(plans)) {
      // x_gate_outbox には索引が無い（実ジョブ flushXGateEvents も同じ走査。X 連動の設定がある環境だけ）。
      const lines = plan.split('\n').filter((l) => !/x_gate_outbox/.test(l));
      for (const l of lines) {
        expect(l, `${name}: ${l}`).not.toMatch(/^SCAN (?!CONSTANT ROW|\(subquery)/);
        if (/^SEARCH (?!\(subquery)/.test(l)) expect(l, `${name}: ${l}`).toMatch(/USING/);
      }
    }
    // マイルは status だけでなく available_at の範囲で絞る（3か所とも）。
    expect(plans.mileageQueue.match(/idx_mileage_event_queue_due \(status=\? AND available_at>\? AND available_at<\?\)/g)).toHaveLength(3);
    expect(plans.mileageQueue).not.toMatch(/idx_mileage_event_queue_due \(status=\?\)/);
    expect(plans.legacyMileage).toMatch(/idx_mileage_event_queue_due \(status=\? AND available_at=\?\)/);
  });

  test('毎分のままと分かった時点で残りの照会を流さない（安い順に打ち切る）', async () => {
    const s = setup();
    const all = recording(s);
    await probeSchedulerWork(all.db, NOW, HORIZON);
    const total = all.queries.length;
    expect(total).toBeGreaterThanOrEqual(Object.keys(SCHEDULER_PROBES).length - 2); // 表が無い2本は記録前に失敗

    // ウェビナー追客が有効 → 最初の1本で終わる。
    insert(s, 'webinar_followup_configs', { webinar_id: 'w1', is_active: 1 });
    const r1 = recording(s);
    expect(await probeSchedulerWork(r1.db, NOW, HORIZON)).toEqual({ pendingNow: true, nextDueAt: null });
    expect(r1.queries).toHaveLength(1);
    s.sqlite.exec('DELETE FROM webinar_followup_configs');

    // 次の分までに送る1:1予約 → 溜まりの照会＋その1本で終わる。
    insert(s, 'friend_scheduled_messages', { id: 'm1', friend_id: 'f1', content: 'x', send_at: Date.parse('2026-12-29T10:03:50Z'), status: 'pending' });
    const r2 = recording(s);
    expect((await probeSchedulerWork(r2.db, NOW, HORIZON)).nextDueAt).toBe(Date.parse('2026-12-29T10:03:50Z'));
    expect(r2.queries).toHaveLength(5);
    expect(r2.queries.length).toBeLessThan(total);
  });

  test('X 連動の設定が無い環境では送信待ちを読まない（処理されない行で毎分に張り付かない）', async () => {
    const s = setup();
    insert(s, 'x_gate_outbox', { id: 'x1', gate_id: 'g', friend_id: 'f', type: 't', source_id: 's', payload: '{}', next_at: NOW - 1000, status: 'pending' });
    expect(decideNextWake(NOW, await probeSchedulerWork(s.db, NOW, HORIZON, { xGateConfigured: false }), 15))
      .toBe(Date.parse('2026-12-29T10:15:00Z'));
    expect(decideNextWake(NOW, await probeSchedulerWork(s.db, NOW, HORIZON, { xGateConfigured: true }), 15))
      .toBe(Date.parse('2026-12-29T10:04:00Z'));
  });
});
