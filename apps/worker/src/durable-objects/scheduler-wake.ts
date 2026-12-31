/**
 * 「何も無い環境は間隔をあける」ための次回起床時刻の決め方（費用対策）。
 *
 * これまで TenantScheduler は、やることが無くても毎分起きて全ジョブの D1 照会を
 * 走らせていた（Durable Objects の稼働時間の大半がこれ）。ここでは tick の最後に
 * 「次に時刻の来る仕事」と「今すぐ処理すべき溜まり」を安い照会で確かめ、
 *   - 溜まりがある／次の仕事が近い → 従来どおり次の分境界
 *   - 何も無い → 次の仕事の時刻（分境界に切り上げ）か、アイドル上限の境界の早い方
 * に起床時刻を決める。
 *
 * 時刻を遅らせないための約束:
 *   1. 次の仕事の時刻は分境界に「切り上げ」る。毎分 tick でも、その仕事が拾われるのは
 *      時刻を過ぎた最初の分境界なので、遅れは従来と同じ（0 分）。
 *   2. 照会に失敗したら毎分に倒す（tick 冒頭で次の分境界を先にアーム済み）。
 *   3. HTTP からの書き込み（管理画面・MCP・LIFF・webhook）は nudge で次の分境界に
 *      引き戻す（tenant-scheduler.ts の nudgeAlarm）。眠っている間に作られた予約も
 *      次の分には照会に乗る。応答後の裏の書き込みが nudge より遅れて終わることがあるので、
 *      最後の nudge から NUDGE_GRACE_MS の間は延ばさない（DO の storage に時刻を残す）。
 *   4. アイドル上限は 60 の約数の分に揃え、UTC の境界に置く。毎時0分（クォータ確認）・
 *      6時間ごとの保守 tick は必ず起床時刻に含まれる。
 */

/** アイドル上限として許す値（分）。60 の約数で、5分ジョブとの整合が取れるものだけ。 */
export const ALLOWED_IDLE_MINUTES = [5, 10, 15, 20, 30] as const;
export const DEFAULT_IDLE_MINUTES = 15;
const MINUTE_MS = 60_000;

/**
 * 環境変数 SCHEDULER_IDLE_MAX_MINUTES の解釈。
 * - 未設定・空 → 既定（15 分）
 * - "0" / "off" / "1" → 無効（毎分起床。従来どおり）
 * - 許可リスト外の値 → 無効側に倒す（設定ミスで配信が遅れるより、費用が戻る方が安全）
 */
export function idleMaxMinutes(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_IDLE_MINUTES;
  const v = raw.trim().toLowerCase();
  if (v === 'off' || v === '0' || v === '1') return 1;
  const n = Number(v);
  return (ALLOWED_IDLE_MINUTES as readonly number[]).includes(n) ? n : 1;
}

/**
 * 環境の DB に置いた「眠らない」スイッチ（account_settings の1行。scheduler-probe.ts）の解釈。
 * 環境変数は配り直さないと変わらないので、すぐ効かせたいときはこちらを使う。
 * - 行が無い（null / undefined） → null（意見なし。環境変数と既定で決まる）
 * - 許可リストの分（5/10/15/20/30） → その分
 * - それ以外（"0" / "off" / "1" / 空文字 / 読めない値） → 1（毎分）
 * 行があるのに読めない値を「意見なし」にすると、止めたつもりで止まらない。毎分に倒す。
 */
export function idleSwitchMinutes(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return (ALLOWED_IDLE_MINUTES as readonly number[]).includes(n) ? n : 1;
}

/** 環境変数と DB のスイッチを合わせた上限。短い方を取る（どちらかが毎分なら毎分）。 */
export function effectiveIdleMinutes(envMinutes: number, switchMinutes: number | null | undefined): number {
  return typeof switchMinutes === 'number' ? Math.min(envMinutes, switchMinutes) : envMinutes;
}

export interface WakeProbe {
  /** 今すぐ処理すべき溜まり（送信中の配信・未処理の受信・未処理のマイル等）があるか。 */
  pendingNow: boolean;
  /** 次に時刻の来る仕事の時刻（ms）。無ければ null。過去の時刻もありうる（取りこぼし分）。 */
  nextDueAt: number | null;
  /** DB の「眠らない」スイッチ（idleSwitchMinutes の結果）。行が無ければ載らない。 */
  idleSwitchMinutes?: number;
}

/**
 * tick の中のジョブが「この環境は毎分のまま」と分かったときの合図（読み取りを増やさないため）。
 * 例: ウェビナー追客のジョブは毎分「有効な設定があるか」を読んでいる。同じことを照会で
 * もう一度読むと、毎分のままの環境では読み取りが純増する。ジョブが読んだ結果をここに残し、
 * DO の alarm はそれを見てアイドル判定の照会を丸ごと省く。
 * キーは scheduled() に渡す ctx（DO では DurableObjectState）。DO の alarm は1つずつ
 * 順に走るので、tick の最初に clear → 最後に take で混ざらない。
 */
const minuteSignals = new WeakMap<object, string>();
export function noteStaysOnMinuteTicks(ctx: object, reason: string): void {
  minuteSignals.set(ctx, reason);
}
export function clearStaysOnMinuteTicks(ctx: object): void {
  minuteSignals.delete(ctx);
}
/** 合図があれば理由を返して消す。 */
export function takeStaysOnMinuteTicks(ctx: object): string | null {
  const reason = minuteSignals.get(ctx) ?? null;
  minuteSignals.delete(ctx);
  return reason;
}

export function nextBoundary(nowMs: number, minutes: number): number {
  const step = minutes * MINUTE_MS;
  return (Math.floor(nowMs / step) + 1) * step;
}

export function ceilMinute(ms: number): number {
  return Math.ceil(ms / MINUTE_MS) * MINUTE_MS;
}

/**
 * GET でも仕事を作り得る入口（計測リンクのクリックでシナリオ登録、LIFF ログインの戻りで
 * 登録・タグ付け、流入経路リンク、LIFF の API（ウェビナー視聴でタグ→シナリオ登録など））。
 * ここに無い GET は読み取りだけとみなす。
 */
const WORK_CREATING_GET_PREFIXES = ['/t/', '/r/', '/auth/', '/api/liff/'];

/**
 * 自分で成功時に nudge している入口（LINE の webhook）。二重に DO を呼ばないよう除外する。
 * 失敗で返る経路（署名不正・本文不正・受付表に書けない）は何も保存していない。
 */
const SELF_NUDGING_PATHS = new Set(['/webhook']);

/**
 * このリクエストのあとにスケジューラを引き戻すべきか。
 * 応答の status は見ない（保存したあとの読み戻しで失敗して 4xx/5xx を返す経路があるため）。
 * 認証で弾かれた要求はこの判定に届く前に返るので、無駄な起床は増えない。
 * HEAD は GET と同じに扱う（Hono は HEAD で GET の処理を動かし、本文だけ捨てる。
 * HEAD /t/:linkId?f=… でもシナリオ登録が起きる）。
 */
export function shouldNudgeScheduler(method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  if (m === 'OPTIONS') return false;
  if (SELF_NUDGING_PATHS.has(pathname)) return false;
  if (m !== 'GET' && m !== 'HEAD') return true;
  return WORK_CREATING_GET_PREFIXES.some((p) => pathname.startsWith(p));
}

/**
 * 最後の nudge からこの時間は、何も無く見えても起床を延ばさない。
 * nudge は応答の直後に走り、実際の書き込み（waitUntil 内のシナリオ登録・受信処理など。
 * 上限はおよそ30秒）はそのあとに終わることがあるため。直後の tick が「空」と見て
 * 15分眠るのを防ぐ。2分あれば、nudge の直後の分境界とその次の分境界の両方で毎分のまま。
 */
export const NUDGE_GRACE_MS = 2 * MINUTE_MS;

/** 最後の nudge が猶予内か（延ばしてはいけないか）。 */
export function recentlyNudged(lastNudgeAt: number | null | undefined, nowMs: number): boolean {
  return typeof lastNudgeAt === 'number' && Number.isFinite(lastNudgeAt) && nowMs - lastNudgeAt < NUDGE_GRACE_MS;
}

/** 次の起床時刻を決める純粋関数。必ず「次の分境界」以上を返す。 */
export function decideNextWake(nowMs: number, probe: WakeProbe | null, idleMinutes: number): number {
  const nextMinute = nextBoundary(nowMs, 1);
  if (idleMinutes <= 1 || probe === null || probe.pendingNow) return nextMinute;
  const idleWake = nextBoundary(nowMs, idleMinutes);
  if (probe.nextDueAt === null || !Number.isFinite(probe.nextDueAt)) return idleWake;
  const dueWake = Math.max(nextMinute, ceilMinute(probe.nextDueAt));
  return Math.min(dueWake, idleWake);
}

/**
 * 照会の結果から次の起床を決める（環境変数の上限 envMinutes と DB のスイッチの両方を見る）。
 * 照会は「環境変数の上限の境界」（horizon）までしか見ていない。スイッチで上限を縮めても、
 * 境界の位置によっては起床が horizon より後になる（上限15分・スイッチ10分・10:11 なら
 * 10分の境界は 10:20、horizon は 10:15）。その間の仕事は照会に入っていないので、
 * 起床は必ず horizon 以下に抑える。
 */
export function decideWakeWithSwitch(nowMs: number, probe: WakeProbe, envMinutes: number): number {
  const wake = decideNextWake(nowMs, probe, effectiveIdleMinutes(envMinutes, probe.idleSwitchMinutes));
  return Math.min(wake, nextBoundary(nowMs, Math.max(1, envMinutes)));
}
