/**
 * アイドル判定の照会（費用対策。scheduler-wake.ts の WakeProbe を作る）。
 *
 * runScheduled() の各ジョブが「今やることがあるか」を見る条件を、そのまま
 * 「horizon（次のアイドル起床時刻）までに時刻が来るものがあるか」に置き換えた照会の集まり。
 *
 * 守っていること:
 *   - 各照会は実ジョブと同じ状態・結合条件を使う。開始を過ぎた予約のリマインダのように
 *     「永久に pending のまま残る行」で毎分起床に張り付かないようにするため。
 *   - 起床時刻は julianday() で出す（Z と +09:00 が混在するため）。実ジョブが文字列比較で
 *     判定している列でも、julianday の最小値は実ジョブが拾う時刻以前になる（早めに起きる側）。
 *   - すべて horizon で上限を切る（既存の索引の範囲検索に乗せ、走査量を毎分ジョブ以下に保つ）。
 *     索引が列そのもの（予約リマインダの (status, scheduled_at)）の照会は、WHERE を実ジョブと
 *     同じ文字列比較で書く（関数で包むと索引の範囲検索が効かない）。
 *   - 溜まりの確認は表ごとに別の照会にする（表が1つ無くても他の溜まりを見落とさない）。
 *   - 時刻を正確に出せない仕事（ウェビナーの追客など）は、有効なら pendingNow にして
 *     毎分起床のまま（従来どおり）にする。
 *   - 表が無い（古いスキーマ）ときはその照会だけ「何も無い」とみなす。それ以外の失敗は
 *     呼び出し側（runSchedulerTick）が毎分起床に倒す。
 *
 * 読み取りを増やさないための約束（費用を下げる目的に反しないように）:
 *   - 各照会の読み取り範囲は、同じ表を毎分読んでいる実ジョブの範囲以下にする
 *     （同じ条件＋horizon で上限を切る。実ジョブが動かない環境〔X 連動の未設定〕では読まない）。
 *   - 「毎分のまま」と分かった時点で残りの照会を流さない（安い順に1本ずつ流して打ち切る）。
 *     溜まり（pendingNow）→ 次の分までに時刻が来る仕事、の順。
 *   - 期限の来た行をまとめて集計しない。期限の来た行が1件でもあれば「次の分に起きる」で
 *     決まるので、各照会はまず「次の分境界までに時刻が来る行」を LIMIT 1／EXISTS で探して打ち切り、
 *     無いときだけ、その先〜horizon の最小時刻を索引の順（ORDER BY … LIMIT 1）か索引の範囲で取る。
 *     期限の来た行が 100 → 10,000 に増えても照会の処理量はほぼ一定（非公開の測定テストで確かめている）。
 *   - マイルは5分ごとの tick でしか処理されないので、毎分ではなく次の5分境界に起きる。
 *     照会は (status, available_at) の索引の範囲（下限＝今から6時間前、上限＝horizon）に乗せ、
 *     再試行を使い切った行（attempts >= 5）は除く（EXPLAIN QUERY PLAN をテストで確かめている）。
 */
import { idleSwitchMinutes, nextBoundary, type WakeProbe } from './scheduler-wake.js';
import { MEET_REMINDER_RECIPIENT_OK } from '../services/meet-consultation-reminders.js';

const JD_UNIX_EPOCH = 2440587.5;
const DAY_MS = 86_400_000;
/** token-refresh.ts の REFRESH_THRESHOLD_MS と同じ値（期限7日前から更新を試みる）。 */
const TOKEN_REFRESH_THRESHOLD_MS = 7 * DAY_MS;
/** webinar-reminders の LEAD_SECONDS（開始5分前に通知）。 */
const WEBINAR_LEAD_SECONDS = 300;
const LEGACY_MILEAGE_HOLD = '9999-12-31T23:59:59';

const jdToMs = (jd: number | null | undefined): number | null =>
  typeof jd === 'number' && Number.isFinite(jd) ? Math.round((jd - JD_UNIX_EPOCH) * DAY_MS) : null;

function isMissingTable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such table/i.test(msg);
}

interface ProbePart {
  pendingNow?: boolean; dueAt?: number | null;
  /** DB の「眠らない」スイッチ（最初の照会だけが返す）。null＝行が無い。 */
  idleSwitch?: number | null;
}
export interface ProbeOptions {
  /** X 連動の送信（flushXGateEvents）が動く環境か。未設定なら送信待ちは処理されないので読まない。 */
  xGateConfigured?: boolean;
}
type Probe = (db: D1Database, nowMs: number, horizonMs: number, opts?: ProbeOptions) => Promise<ProbePart>;

async function first<T>(db: D1Database, sql: string, ...binds: unknown[]): Promise<T | null> {
  return db.prepare(sql).bind(...binds).first<T>();
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * 今すぐ処理すべき溜まり。どれか1つでもあれば毎分起床のまま。
 * 表ごとに別の照会にする（1本にまとめると、表が1つ無いだけで他の溜まりまで「無し」に
 * なってしまうため。表が無いときはその照会だけ無視される）。
 */
const queueProbe = (table: string, where: string): Probe => async (db: D1Database) => {
  const row = await first<{ n: number }>(db, `SELECT EXISTS(SELECT 1 FROM ${table} WHERE ${where}) AS n`);
  return { pendingNow: (row?.n ?? 0) > 0 };
};
const pendingInbound = queueProbe('inbound_event_receipts', `status IN ('pending','processing')`);
const sendingBroadcasts = queueProbe('broadcasts', `status = 'sending'`);
const deliveringScenarios = queueProbe('friend_scenarios', `status = 'delivering'`);
const sendingFriendMessages = queueProbe('friend_scheduled_messages', `status = 'sending'`);

/** マイルの処理は5分ごとの tick だけ（scheduled.ts の isFiveMinuteTick）。 */
const MILEAGE_STEP_MINUTES = 5;
const nextMileageTick = (now: number) => nextBoundary(now, MILEAGE_STEP_MINUTES);
const ceilMileageTick = (ms: number) => Math.ceil(ms / (MILEAGE_STEP_MINUTES * 60_000)) * MILEAGE_STEP_MINUTES * 60_000;

/**
 * 処理中のまま残ったマイル（途中で落ちた実行）。実ジョブが5分ごとの tick で10分たった行を
 * pending に戻すので、毎分ではなく次の5分境界に起きる。
 */
const processingMileage: Probe = async (db, now) => {
  const row = await first<{ n: number }>(db,
    `SELECT EXISTS(SELECT 1 FROM mileage_event_queue WHERE status = 'processing') AS n`);
  return { dueAt: (row?.n ?? 0) > 0 ? nextMileageTick(now) : null };
};

/**
 * 予約配信（全員・タグ宛）。実ジョブは JS で new Date(scheduled_at) <= now を見る。
 * 1本目: 次の分境界までに時刻が来る予約が1件でもあれば打ち切る（LIMIT 1）。
 * 2本目: 無ければ horizon までの予約と、SQLite で時刻を読めない予約（JS では読めるかもしれない
 * ので JS で判定する。普通は0件）だけを読み、JS で最小時刻を出す。
 */
const scheduledBroadcasts: Probe = async (db, now, horizon) => {
  const soon = await first<{ scheduled_at: string }>(db,
    `SELECT scheduled_at FROM broadcasts
      WHERE status = 'scheduled' AND scheduled_at IS NOT NULL
        AND julianday(scheduled_at) <= julianday(?) LIMIT 1`, iso(nextBoundary(now, 1)));
  if (soon) {
    // 判定は実ジョブと同じ JS。JS で読めない書式なら早道を使わず2本目で従来どおり判定する。
    const t = new Date(soon.scheduled_at).getTime();
    if (Number.isFinite(t) && t <= nextBoundary(now, 1)) return { dueAt: t };
  }
  const { results } = await db.prepare(
    `SELECT scheduled_at FROM broadcasts
      WHERE status = 'scheduled' AND scheduled_at IS NOT NULL
        AND (julianday(scheduled_at) IS NULL OR julianday(scheduled_at) <= julianday(?))`,
  ).bind(iso(horizon)).all<{ scheduled_at: string }>();
  let min: number | null = null;
  for (const r of results ?? []) {
    const t = new Date(r.scheduled_at).getTime();
    // 読めない時刻は実ジョブでは永久に拾われないので、起床の理由にしない。
    if (Number.isFinite(t) && (min === null || t < min)) min = t;
  }
  return { dueAt: min };
};

/**
 * シナリオ（ステップ配信）。idx_scenarios_due_epoch（julianday の式索引）の順に読み、
 * 有効なシナリオの最初の1行で止める（LIMIT 1）。期限の来た行が何件あっても最初の1行で終わる。
 */
const stepDeliveries: Probe = async (db, _now, horizon) => {
  const row = await first<{ jd: number | null }>(db,
    `SELECT julianday(fs.next_delivery_at) AS jd
       FROM friend_scenarios fs INDEXED BY idx_scenarios_due_epoch
       INNER JOIN scenarios s ON fs.scenario_id = s.id
      WHERE fs.status = 'active' AND s.is_active = 1
        AND fs.next_delivery_at IS NOT NULL
        AND julianday(fs.next_delivery_at) <= julianday(?)
      ORDER BY julianday(fs.next_delivery_at) LIMIT 1`, iso(horizon));
  return { dueAt: jdToMs(row?.jd) };
};

/** 友だち1人宛ての予約送信（send_at は epoch ms）。(status, send_at) の索引の順に最初の1行だけ読む。 */
const friendScheduledMessages: Probe = async (db, _now, horizon) => {
  const row = await first<{ t: number | null }>(db,
    `SELECT send_at AS t FROM friend_scheduled_messages
      WHERE status = 'pending' AND send_at <= ? ORDER BY send_at LIMIT 1`, horizon);
  return { dueAt: row?.t ?? null };
};

/**
 * 個別予約・イベント予約・Meet 相談のリマインダ（開始前のものだけ）。
 *
 * WHERE は実ジョブと同じ文字列比較（r.scheduled_at <= ?、開始は > ?）にする。
 * julianday(r.scheduled_at) で書くと (status, scheduled_at) の索引で範囲検索できず、
 * 未来の予約を全部なめてしまうため（EXPLAIN QUERY PLAN をテストで確かめている）。
 * 起床時刻は julianday の最小値（早い側）。ただし julianday で読めない行は「今」として扱う。
 *
 * 1本目: 文字列ではもう時刻を過ぎている行（実ジョブが今すぐ拾う行）が1件でもあれば、
 *        そこで打ち切って「今」にする（EXISTS。期限の来た行を集計しない）。
 * 2本目: 無ければ、今より後〜horizon（文字列の範囲＝索引の範囲。期限の来た行は範囲の外）の
 *        julianday の最小値を出す。
 * fromWhere(range) は「FROM …（結合）WHERE 実ジョブと同じ条件」で、range の ? の後ろに
 * 開始時刻の ?（今）が1つ続く。
 */
const reminderProbe = (fromWhere: (range: string) => string): Probe => async (db, now, horizon) => {
  const n = iso(now);
  const due = await first<{ n: number }>(db,
    `SELECT EXISTS(SELECT 1 ${fromWhere('r.scheduled_at <= ?')}) AS n`, n, n);
  if ((due?.n ?? 0) > 0) return { dueAt: now };
  const row = await first<{ jd: number | null }>(db,
    `SELECT MIN(COALESCE(julianday(r.scheduled_at), julianday(?))) AS jd
       ${fromWhere('r.scheduled_at > ? AND r.scheduled_at <= ?')}`, n, n, iso(horizon), n);
  return { dueAt: jdToMs(row?.jd) };
};
const bookingReminders = reminderProbe((range) => `FROM booking_reminders r
       INNER JOIN bookings b ON b.id = r.booking_id
      WHERE r.status IN ('pending','failed') AND ${range}
        AND b.status = 'confirmed' AND b.starts_at > ?`);
const eventReminders = reminderProbe((range) => `FROM event_booking_reminders r
       INNER JOIN event_bookings b ON b.id = r.booking_id
       INNER JOIN event_slots s ON s.id = b.slot_id
      WHERE r.status IN ('pending','failed') AND ${range}
        AND b.status = 'confirmed' AND s.starts_at > ?`);
// 送れない相手（ブロック・停止中のアカウント・取り消し済みの予約）の行では起きない。実ジョブも拾わない。
const meetReminders = reminderProbe((range) => `FROM meet_consultation_reminders r
       INNER JOIN meet_consultations c ON c.id = r.consultation_id
       INNER JOIN friends f ON f.id = c.friend_id
       INNER JOIN line_accounts la ON la.id = f.line_account_id
      WHERE r.status IN ('pending','failed') AND r.retry_count < 3
        AND ${range}
        AND c.status = 'confirmed' AND c.starts_at > ?
        AND ${MEET_REMINDER_RECIPIENT_OK}`);

/**
 * ウェビナー開始5分前の通知（epoch 秒）。(notified_at, session_start_at) の索引の順に読み、
 * 条件に合う最初の1行で止める（LIMIT 1）。
 */
const webinarReminders: Probe = async (db, now, horizon) => {
  const nowS = Math.floor(now / 1000);
  const row = await first<{ s: number | null }>(db,
    `SELECT r.session_start_at AS s FROM webinar_registrations r
       JOIN webinars w ON w.id = r.webinar_id
      WHERE r.notified_at IS NULL AND w.status = 'active'
        AND r.session_start_at <= ? AND r.session_start_at + w.duration_seconds > ?
      ORDER BY r.session_start_at LIMIT 1`,
    Math.floor(horizon / 1000) + WEBINAR_LEAD_SECONDS, nowS);
  return { dueAt: row?.s == null ? null : (row.s - WEBINAR_LEAD_SECONDS) * 1000 };
};

/**
 * 環境の DB に置く「眠らない」スイッチ（すぐ効かせるための切り戻し。scheduler-wake.ts の idleSwitchMinutes）。
 * 置き場は既存の account_settings（環境全体の設定は line_account_id='__global__'。inbound-policy.ts と同じ）。
 * 画面・API からは書けない（この key を扱うルートは無い）。書くのは運用側の SQL だけ:
 *   INSERT INTO account_settings (id, line_account_id, key, value)
 *   VALUES ('global:scheduler_idle_max_minutes', '__global__', 'scheduler_idle_max_minutes', '0')
 *   ON CONFLICT(line_account_id, key) DO UPDATE SET value = excluded.value;
 * 戻すときはその行を DELETE する。
 */
export const IDLE_SWITCH_ACCOUNT = '__global__';
export const IDLE_SWITCH_KEY = 'scheduler_idle_max_minutes';
const IDLE_SWITCH_SQL = `(SELECT value FROM account_settings WHERE line_account_id = ? AND key = ?)`;

/**
 * スイッチの読み取りに失敗したときの例外。「表が無い」として握りつぶされないよう、
 * 元の文面（no such table …）を message に入れない（呼び出し側が毎分起床に倒す）。
 */
class IdleSwitchUnreadable extends Error {
  constructor(readonly original: unknown) { super('scheduler idle switch could not be read'); }
}
const mentionsTable = (err: unknown, table: string) =>
  isMissingTable(err) && (err instanceof Error ? err.message : String(err)).includes(table);

/**
 * 最初の照会。ウェビナーの追客は「出来事の時刻＋設定の分」で決まり、列から出せないので、
 * 有効なら毎分のまま。同じ1本の中で「眠らない」スイッチの行も読む（照会の本数を増やさない。
 * 増える読み取りは account_settings の UNIQUE(line_account_id, key) 索引で最大1行）。
 * 追客の表が無い古い形の環境では、スイッチだけを読み直す。スイッチを読めなければ投げる。
 */
const webinarFollowups: Probe = async (db) => {
  let row: { sw: string | null; n: number } | null;
  try {
    row = await first<{ sw: string | null; n: number }>(db,
      `SELECT ${IDLE_SWITCH_SQL} AS sw,
              EXISTS(SELECT 1 FROM webinar_followup_configs WHERE is_active = 1) AS n`,
      IDLE_SWITCH_ACCOUNT, IDLE_SWITCH_KEY);
  } catch (err) {
    if (!mentionsTable(err, 'webinar_followup_configs')) throw new IdleSwitchUnreadable(err);
    try {
      const only = await first<{ sw: string | null }>(db, `SELECT ${IDLE_SWITCH_SQL} AS sw`, IDLE_SWITCH_ACCOUNT, IDLE_SWITCH_KEY);
      row = { sw: only?.sw ?? null, n: 0 };
    } catch (inner) { throw new IdleSwitchUnreadable(inner); }
  }
  return { pendingNow: (row?.n ?? 0) > 0, idleSwitch: idleSwitchMinutes(row?.sw) };
};

/**
 * リマインダ（基準日＋ステップのずらし分）。実ジョブと同じ式を評価する。
 * 1本目: 次の分境界までに時刻が来る未配信のステップが1件でもあれば打ち切る（EXISTS）。
 * 2本目: 無ければ、次の分境界より後〜horizon の最小時刻（idx_friend_reminders_due の範囲。
 *        期限の来た行は範囲の外）。
 * 3本目: SQLite で読めない基準日（JS では読めることがある。普通は0件）は JS で時刻を出す。
 */
const REMINDER_DELIVERY_FROM = `FROM reminders r CROSS JOIN reminder_steps rs ON rs.reminder_id = r.id
       CROSS JOIN friend_reminders fr ON fr.reminder_id = r.id
      WHERE r.is_active = 1 AND fr.status = 'active'`;
const REMINDER_NOT_DELIVERED = `NOT EXISTS (SELECT 1 FROM friend_reminder_deliveries d
          WHERE d.friend_reminder_id = fr.id AND d.reminder_step_id = rs.id)`;
const reminderTarget = (op: string) =>
  `julianday(fr.target_date) ${op} julianday(?, printf('%+d minutes', -rs.offset_minutes))`;
const reminderDeliveries: Probe = async (db, now, horizon) => {
  const soon = iso(nextBoundary(now, 1));
  const due = await first<{ n: number }>(db,
    `SELECT EXISTS(SELECT 1 ${REMINDER_DELIVERY_FROM}
        AND ${reminderTarget('<=')} AND ${REMINDER_NOT_DELIVERED}) AS n`, soon);
  if ((due?.n ?? 0) > 0) return { dueAt: now };
  const row = await first<{ jd: number | null }>(db,
    `SELECT MIN(julianday(fr.target_date) + rs.offset_minutes / 1440.0) AS jd ${REMINDER_DELIVERY_FROM}
        AND ${reminderTarget('>')} AND ${reminderTarget('<=')}
        AND ${REMINDER_NOT_DELIVERED}`, soon, iso(horizon));
  let min = jdToMs(row?.jd);
  const { results } = await db.prepare(
    `SELECT fr.target_date, rs.offset_minutes ${REMINDER_DELIVERY_FROM}
        AND julianday(fr.target_date) IS NULL AND ${REMINDER_NOT_DELIVERED}`,
  ).bind().all<{ target_date: string; offset_minutes: number }>();
  for (const r of results ?? []) {
    // 実ジョブ（getDueReminderDeliveries）と同じ JS の計算。読めない基準日は起床の理由にしない。
    const t = new Date(r.target_date).getTime() + r.offset_minutes * 60_000;
    if (Number.isFinite(t) && (min === null || t < min)) min = t;
  }
  return { dueAt: min };
};

/**
 * マイルの反映（5分ごとの tick で処理される）。
 *
 * available_at の書式は混在する（登録時は JST の "…T…+09:00"、失敗後の再試行は
 * datetime() の UTC "YYYY-MM-DD HH:MM:SS"）。索引 (status, available_at, created_at) の
 * 範囲検索に乗せるため、範囲は「どの書式でも取りこぼさない」文字列の上下限で切り、
 * 時刻の正確な比較は julianday で残った行だけに掛ける:
 *   - 上限: 時刻 t の JST 表記（同じ時刻のどの書式の文字列もこれ以下）
 *   - 下限: 時刻 t の UTC 空白区切り表記（同じ時刻のどの書式の文字列もこれ以上）
 * 下限は「今から6時間前」。再試行の待ちは最大60分なので、使い切っていない行が
 * 6時間以上残るのは実ジョブの1回100件を超える滞留のときだけ（そのときも起床は
 * 15分境界＝5分 tick に揃うので、処理は続く）。再試行を使い切った行（attempts >= 5）は
 * 実ジョブも拾わないので除く。下限があるので、使い切った行が溜まっても読むのは6時間分まで。
 *
 * 1本目（EXISTS）は最初に見つかった時点で止まる。今すぐの行があれば次の5分境界。
 * 無ければ2本目（状態ごとに索引の順で最初の1行＝LIMIT 1）で horizon までの最小時刻を出す。
 */
const MILEAGE_LOOKBACK_MS = 6 * 60 * 60_000;
const JST_OFFSET_MS = 9 * 60 * 60_000;
const utcSpace = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const jstIso = (ms: number) => `${new Date(ms + JST_OFFSET_MS).toISOString().slice(0, -1)}+09:00`;
const MILEAGE_RANGE = `available_at >= ? AND available_at <= ? AND attempts < 5 AND julianday(available_at) <= julianday(?)`;
const mileageFirst = (status: string) =>
  `SELECT * FROM (SELECT julianday(available_at) AS jd FROM mileage_event_queue
     WHERE status = '${status}' AND ${MILEAGE_RANGE} ORDER BY available_at LIMIT 1)`;
const mileageQueue: Probe = async (db, now, horizon) => {
  const lower = utcSpace(now - MILEAGE_LOOKBACK_MS);
  const row = await first<{ jd: number | null }>(db,
    `SELECT CASE
        WHEN EXISTS(SELECT 1 FROM mileage_event_queue
                     WHERE status IN ('pending','failed') AND ${MILEAGE_RANGE}) THEN 0
        ELSE (SELECT MIN(jd) FROM (${mileageFirst('pending')} UNION ALL ${mileageFirst('failed')}))
      END AS jd`,
    lower, jstIso(now), iso(now),
    lower, jstIso(horizon), iso(horizon),
    lower, jstIso(horizon), iso(horizon));
  if (row?.jd == null) return { dueAt: null };
  if (row.jd === 0) return { dueAt: nextMileageTick(now) };
  const due = jdToMs(row.jd);
  return { dueAt: due === null ? null : Math.max(nextMileageTick(now), ceilMileageTick(due)) };
};

/**
 * 旧形式の保留行（available_at = 9999-12-31…）。実ジョブと同じく、移行時の記録表
 * （_line_harness_legacy_mileage_claims）に行があるものだけ処理される。表が無ければ
 * この照会は「表が無い」で無視される（実ジョブも拾わない）。数は移行時に決まり、増えない。
 */
const legacyMileage: Probe = async (db, now) => {
  const row = await first<{ n: number }>(db,
    `SELECT EXISTS(SELECT 1 FROM mileage_event_queue q
       WHERE q.status IN ('pending','failed') AND q.available_at = ? AND q.attempts < 5
         AND EXISTS(SELECT 1 FROM _line_harness_legacy_mileage_claims c
                     WHERE c.engagement_event_id = q.engagement_event_id)) AS n`, LEGACY_MILEAGE_HOLD);
  return { dueAt: (row?.n ?? 0) > 0 ? nextMileageTick(now) : null };
};

/**
 * X 連動の送信待ち（next_at は epoch ms）。この表には (status, next_at) の索引が無く、
 * 実ジョブ（flushXGateEvents）と同じく表を走査する。実ジョブは X 連動の設定がある環境でしか
 * 動かないので、設定が無ければ読まない（読んでも処理されず、毎分起床に張り付くだけ）。
 */
const xGateOutbox: Probe = async (db, now, horizon, opts) => {
  if (opts?.xGateConfigured === false) return {};
  // 1本目: 次の分境界までに送る行が1件でもあれば、見つけた時点で打ち切る（索引が無いので全体の MIN は高い）。
  const due = await first<{ n: number }>(db,
    `SELECT EXISTS(SELECT 1 FROM x_gate_outbox WHERE status = 'pending' AND next_at <= ?) AS n`, nextBoundary(now, 1));
  if ((due?.n ?? 0) > 0) return { dueAt: now };
  const row = await first<{ t: number | null }>(db,
    `SELECT MIN(next_at) AS t FROM x_gate_outbox WHERE status = 'pending' AND next_at <= ?`, horizon);
  return { dueAt: row?.t ?? null };
};

/**
 * LINE のアクセストークン更新（期限の7日前から。失敗時の待ちは設定に保存）。
 * 判定は JS（実ジョブと同じ new Date）。
 * 1本目: 期限が次の分境界＋7日以内か、期限が無い・SQLite で読めないアカウントだけを
 *        少数（TOKEN_CANDIDATES）読み、JS で今すぐと分かれば打ち切る。
 * 2本目: 無ければ従来どおり有効なアカウントを全部読む（ここでも次の分に決まった時点で打ち切る）。
 *        1本目は早道にすぎず、判定は2本目が従来と同じ（SQLite と JS の読み違いで遅れない）。
 */
const TOKEN_CANDIDATES = 20;
type TokenAccount = { id: string; token_expires_at: string | null; updated_at: string };
async function tokenDueAt(db: D1Database, now: number, a: TokenAccount): Promise<number> {
  let due = a.token_expires_at ? new Date(a.token_expires_at).getTime() - TOKEN_REFRESH_THRESHOLD_MS : now;
  if (!Number.isFinite(due)) due = now;
  if (due <= now) {
    // 失敗後の待ち（line_token_refresh_retry）があればその時刻まで実ジョブも何もしない。
    const s = await first<{ value: string }>(db,
      `SELECT value FROM account_settings WHERE line_account_id = ? AND key = 'line_token_refresh_retry'`, a.id)
      .catch(() => null);
    try {
      const retry = s ? JSON.parse(s.value) as { nextAt?: number; revision?: string } : null;
      if (retry && retry.revision === a.updated_at && typeof retry.nextAt === 'number' && retry.nextAt > now) due = retry.nextAt;
    } catch { /* 読めなければ今すぐ扱い */ }
  }
  return due;
}
const tokenRefresh: Probe = async (db, now) => {
  const soon = nextBoundary(now, 1);
  const { results: candidates } = await db.prepare(
    `SELECT id, token_expires_at, updated_at FROM line_accounts
      WHERE is_active = 1 AND (token_expires_at IS NULL OR julianday(token_expires_at) IS NULL
        OR julianday(token_expires_at) <= julianday(?)) LIMIT ${TOKEN_CANDIDATES}`,
  ).bind(iso(soon + TOKEN_REFRESH_THRESHOLD_MS)).all<TokenAccount>();
  for (const a of candidates ?? []) {
    const due = await tokenDueAt(db, now, a);
    if (due <= soon) return { dueAt: due };
  }
  const { results } = await db.prepare(
    `SELECT id, token_expires_at, updated_at FROM line_accounts WHERE is_active = 1`,
  ).all<TokenAccount>();
  let min: number | null = null;
  for (const a of results ?? []) {
    const due = await tokenDueAt(db, now, a);
    if (min === null || due < min) min = due;
    // 次の分に起きると決まった。残りのアカウントの待ち（設定の照会）は読まない。
    if (min <= soon) break;
  }
  return { dueAt: min };
};

/**
 * 照会を流す順番（安い順）。前半は「毎分のまま」を決める溜まり、後半は時刻の来る仕事。
 * どこかで毎分のままと決まったら、残りは流さない（probeSchedulerWork）。
 */
const STAY_ON_MINUTE_PROBES = {
  webinarFollowups, pendingInbound, sendingBroadcasts, deliveringScenarios, sendingFriendMessages,
} as const;
const DUE_PROBES = {
  friendScheduledMessages, xGateOutbox, webinarReminders,
  bookingReminders, eventReminders, meetReminders, tokenRefresh,
  scheduledBroadcasts, stepDeliveries, reminderDeliveries,
  processingMileage, mileageQueue, legacyMileage,
} as const;

export const SCHEDULER_PROBES: Readonly<Record<string, Probe>> = { ...STAY_ON_MINUTE_PROBES, ...DUE_PROBES };
/** 流す順番（テスト用に公開）。 */
export const SCHEDULER_PROBE_ORDER: readonly string[] = Object.keys(SCHEDULER_PROBES);

/**
 * 照会を安い順に1本ずつ流して WakeProbe にする。表が無い照会は無視、それ以外の失敗は投げる
 * （呼び出し側が毎分起床に倒す）。
 * 打ち切り: 溜まりが見つかった、または次の分境界までに時刻の来る仕事が見つかった時点で
 * 「毎分のまま」が決まる（decideNextWake は次の分境界より早くは起こさない）ので、残りは流さない。
 */
export async function probeSchedulerWork(
  db: D1Database, nowMs: number, horizonMs: number, opts: ProbeOptions = {},
): Promise<WakeProbe> {
  const run = async (probe: Probe): Promise<ProbePart> => {
    try { return await probe(db, nowMs, horizonMs, opts); }
    catch (err) { if (isMissingTable(err)) return {}; throw err; }
  };
  const nextMinute = nextBoundary(nowMs, 1);
  let nextDueAt: number | null = null;
  let idleSwitch: number | null = null;
  // スイッチの行があるときだけ結果に載せる（行が無い環境の結果は従来と同じ形）。
  const result = (pendingNow: boolean): WakeProbe =>
    idleSwitch === null ? { pendingNow, nextDueAt } : { pendingNow, nextDueAt, idleSwitchMinutes: idleSwitch };
  for (const probe of Object.values(SCHEDULER_PROBES)) {
    const p = await run(probe);
    if (typeof p.idleSwitch === 'number') idleSwitch = p.idleSwitch;
    // スイッチが「毎分」なら、残りの照会は流さない（どうせ延ばさない）。
    if (idleSwitch !== null && idleSwitch <= 1) return result(true);
    if (typeof p.dueAt === 'number' && Number.isFinite(p.dueAt) && (nextDueAt === null || p.dueAt < nextDueAt)) nextDueAt = p.dueAt;
    if (p.pendingNow) return result(true);
    if (nextDueAt !== null && nextDueAt <= nextMinute) break;
  }
  return result(false);
}
