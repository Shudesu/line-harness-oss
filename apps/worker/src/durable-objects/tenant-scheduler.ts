/**
 * テナント Worker の定期ジョブ (配信・リマインド・insight 取得など) を
 * 自走させる Durable Object。
 *
 * これまでは Cron Trigger (wrangler.toml [triggers]) が唯一の起動源だったが、
 * Cron Trigger の設定はプラットフォーム側の管理下にあり、環境によっては
 * トリガーが一度も発火しないまま放置され得る — しかも失敗ではなくただ
 * 「何も起きない」ため、気づくのがほぼ不可能という壊れ方をする。
 *
 * DO alarm はオブジェクト自身が持つ状態なので、この問題を構造的に避けられる:
 * alarm をセットしたら、それがどこで動いていようと自分自身で発火する。
 * さらに alarm ハンドラは「次の alarm を仕事より先にセットする」ことで
 * 1 tick の失敗がチェーン全体を止めない自己修復スケジュールになる。
 *
 * ## バインディング名・クラス名 (この2つの命名は他システムから参照される)
 * - class_name: TenantScheduler (このクラス)
 * - binding name: TENANT_SCHEDULER (apps/worker/wrangler.toml、および
 *   テナントを自動プロビジョニングする scripts/lib/tenant-wrangler.ts の両方で
 *   同名にすること — 片方だけ変えると「デプロイは成功するが alarm は一生
 *   armed されない」という気づきにくい壊れ方をする)
 *
 * ## 二重発火の扱い
 * 自己ホスト環境は Cron Trigger を使い続けられる仕様なので、DO alarm と
 * Cron Trigger の両方が同じ分に発火し得る。ここでは新しい排他制御を足さず、
 * scheduled() が呼び出すジョブ本体 (services/broadcast.ts の
 * `UPDATE ... WHERE status = 'scheduled'` などの楽観ロック / claim パターン)
 * が既に「同時に2回呼ばれても安全」という前提で書かれていることに乗る。
 * 現行の Cron Trigger 構成 (分足と6時間足の2本) 自体が、6時間境界の
 * 分では scheduled() を2回呼ぶ (トリガーごとに1回) ため、二重発火への耐性は
 * 今日のコードに既に要求されており実績もある。DO を足しても保証すべき
 * 前提の性質は変わらない。
 */
import { DurableObject } from 'cloudflare:workers';
import { scheduled } from '../scheduled.js';
import type { Env } from '../index.js';
import {
  clearStaysOnMinuteTicks, decideWakeWithSwitch, idleMaxMinutes, nextBoundary, recentlyNudged, takeStaysOnMinuteTicks,
} from './scheduler-wake.js';
import { probeSchedulerWork } from './scheduler-probe.js';
import { xGateConfigured } from '../services/x-gate-client.js';

/** 最後の nudge 時刻を残す storage のキー。 */
export const LAST_NUDGE_KEY = 'scheduler:lastNudgeAt';
/** 管理側が受け付けを止めている期限の置き場（lib/hc-fence.ts の HC_FENCE_KEY と同じ値。循環 import を避けてここにも書く）。 */
const HC_FENCE_STORAGE_KEY = 'hc:fenceUntil';
/** nudge 時刻を storage に書く最短間隔。NUDGE_GRACE_MS（2分）より十分短くする。 */
export const NUDGE_PERSIST_INTERVAL_MS = 30_000;

/** 分足 cron ("* * * * *") と同じ粒度で自分自身を再アームする間隔。 */
export const SCHEDULER_TICK_INTERVAL_MS = 60_000;

/**
 * 次の分境界 (UTC 分の頭) にアラインしたアラーム時刻。`now + 60s` で再アーム
 * すると alarm 発火レイテンシぶんずつ tick が毎回前方へドリフトし、繰り上がりが
 * 分0をまたいだ時間帯は isHourlyTick (毎時クォータチェック) 等の「特定の分」判定が
 * silent にスキップされる。分境界に張り直せばドリフトは毎 tick リセットされる。
 */
export function nextMinuteBoundary(nowMs: number): number {
  return (Math.floor(nowMs / SCHEDULER_TICK_INTERVAL_MS) + 1) * SCHEDULER_TICK_INTERVAL_MS;
}

/** DO インスタンスは1テナントにつき1つで足りるので固定名で解決する。 */
export const SCHEDULER_INSTANCE_NAME = 'scheduler';

/**
 * 6時間足 cron (0時起点で6時間おき) の境界判定。UTC 0時起点で6時間ごと、分は0。
 * Cloudflare の Cron Trigger が実際にこの文字列にマッチする分だけ scheduled()
 * をもう一度呼ぶのと同じタイミングを再現する。
 */
export function isSixHourBoundary(now: Date): boolean {
  return now.getUTCMinutes() === 0 && now.getUTCHours() % 6 === 0;
}

/**
 * DurableObjectStorage のうち、このスケジューラが実際に使う部分だけを
 * 切り出したインターフェース。DO ランタイムなしでもテストできるように、
 * alarm ハンドラ本体はこの最小インターフェースだけに依存させている。
 */
export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(time: number | Date): Promise<void>;
}

/** scheduled() に渡す最小限のイベント形。cron と scheduledTime しか読まれない。 */
export interface SchedulerTickEvent {
  cron: string;
  scheduledTime: number;
}

export type RunSchedulerJobs = (event: SchedulerTickEvent) => Promise<void>;

/**
 * 仕事のあとに「次はいつ起きればよいか」を決める関数（費用対策・scheduler-wake.ts）。
 * 戻り値は次の分境界以上の時刻。null／例外なら毎分起床のまま。
 * stillQuiet() が false（tick 中、または直前 NUDGE_GRACE_MS 以内に nudge が来た）なら延ばさない。
 */
export interface IdlePlan {
  plan(now: Date): Promise<number | null>;
  stillQuiet(): boolean | Promise<boolean>;
}

/**
 * DO の alarm ハンドラ本体。
 *
 * 最重要の順序: 次のアラームを "先に" セットしてから仕事をする。
 * 仕事 (runJobs) が例外を投げても、次 tick のアラームは既にセット済みなので
 * チェーンは死なない — 失われるのはこの1 tick 分の仕事だけになる。逆順に
 * すると、仕事が失敗した瞬間に次のアラームが二度とセットされず、以後
 * 誰かが気づいて手動で叩き直すまで配信・リマインドが永久に止まる。
 *
 * runJobs の例外はここで握りつぶす (再 throw しない)。DO ランタイムは
 * alarm ハンドラが例外を投げると自動リトライする仕組みを持っており、
 * 再 throw するとその自動リトライ分のアラームと、上で明示的にセットした
 * 次アラームの分とで二重に発火し得る。自前でスケジュールを持つ以上、
 * ランタイム側の自動リトライには任せない。
 */
export async function runSchedulerTick(
  storage: AlarmStorage,
  runJobs: RunSchedulerJobs,
  now: Date = new Date(),
  idle?: IdlePlan,
): Promise<void> {
  // 1. 再アーム最優先。work の成否を待たない。分境界アライン (nextMinuteBoundary
  //    のコメント参照) — ドリフトで毎時 tick が飛ばないように。
  const nextMinute = nextMinuteBoundary(now.getTime());
  await storage.setAlarm(nextMinute);

  // 2. 実ジョブ。cron trigger が発火したときと同じ event 形を渡し、
  //    scheduled() 内の event.cron 分岐 (mileage キュー / 6h ジョブ) を
  //    そのまま再利用する。
  try {
    await runJobs({ cron: '* * * * *', scheduledTime: now.getTime() });

    // Cloudflare Cron Triggers は "* * * * *" と "0 */6 * * *" が同時に
    // マッチする分では scheduled() を2回呼ぶ (トリガーごとに1回)。DO でも
    // 同じ回数だけ呼び、6h ジョブ側の event.cron 分岐を正しく踏ませる。
    if (isSixHourBoundary(now)) {
      await runJobs({ cron: '0 */6 * * *', scheduledTime: now.getTime() });
    }
  } catch (err) {
    console.error('[TenantScheduler] tick failed (next alarm already armed):', err);
  }

  // 2. 何も無ければ次の起床を延ばす。仕事のあとに照会するので、この tick で作られた
  //    次の仕事（次のステップ等）も見える。失敗・nudge 済みなら毎分のまま。
  if (!idle) return;
  try {
    const wake = await idle.plan(now);
    if (wake !== null && wake > nextMinute && await idle.stillQuiet()) await storage.setAlarm(wake);
  } catch (err) {
    console.error('[TenantScheduler] idle plan failed (staying on minute ticks):', err);
  }
}

/**
 * HTTP からの書き込みで呼ぶ「次の分には起きる」。アラームが無い、または次の分境界より
 * 先に延びていれば次の分境界へ引き戻す。延びていなければ getAlarm 1回だけ。
 */
export async function nudgeAlarm(storage: AlarmStorage, now: Date = new Date()): Promise<boolean> {
  const nextMinute = nextMinuteBoundary(now.getTime());
  const existing = await storage.getAlarm();
  if (existing !== null && existing <= nextMinute) return false;
  await storage.setAlarm(nextMinute);
  return true;
}

/**
 * alarm が外れていたら再アームする。webhook 受信のたびに呼ばれる想定なので
 * 軽量に保つ — getAlarm() 1回で、外れているときだけ setAlarm() を足す。
 * 戻り値は「今回アームし直したか」で、テストで観測しやすくするためのもの。
 */
export async function ensureAlarmArmed(
  storage: AlarmStorage,
  now: Date = new Date(),
): Promise<boolean> {
  const existing = await storage.getAlarm();
  if (existing !== null) return false;
  await storage.setAlarm(nextMinuteBoundary(now.getTime()));
  return true;
}

export class TenantScheduler extends DurableObject<Env['Bindings']> {
  constructor(ctx: DurableObjectState, env: Env['Bindings']) {
    super(ctx, env);
    // このオブジェクトへの最初のアクセス (どの経路であれ) で必ず一度は
    // armed 状態にする。blockConcurrencyWhile 中は他のリクエストが待たされる
    // ので、以後の alarm()/ensureArmed() 呼び出しと競合しない。
    // コンストラクタは async にできないので、失敗時は自前で catch して
    // unhandled rejection にしない (blockConcurrencyWhile 自体の
    // 「失敗時は DO をリセットする」という挙動はコールバック内の reject で
    // 別途トリガーされる — ここでの catch はそれを妨げない)。
    ctx.blockConcurrencyWhile(async () => {
      await ensureAlarmArmed(ctx.storage);
    }).catch((err) => {
      console.error('[TenantScheduler] initial arm-on-construct failed:', err);
    });
  }

  /** nudge() を受けた回数。tick の途中で書き込みがあったら起床を延ばさないために使う。 */
  private nudges = 0;
  /** 最後に nudge を受けた時刻（メモリ上。DO が退避されると消えるので storage にも残す）。 */
  private lastNudgeAt: number | null = null;
  /** storage に最後に書いた nudge 時刻。書き込みを NUDGE_PERSIST_INTERVAL_MS に1回へ抑える。 */
  private lastPersistedNudgeAt: number | null = null;

  /** tick の最後に「最後の nudge から猶予内か」を確かめる（メモリと storage の新しい方）。 */
  private async nudgedRecently(nowMs: number): Promise<boolean> {
    if (recentlyNudged(this.lastNudgeAt, nowMs)) return true;
    const stored = await this.ctx.storage.get<number>(LAST_NUDGE_KEY);
    // storage の値は書き込みを間引いた分（最大 NUDGE_PERSIST_INTERVAL_MS）古いことがある。
    // 退避後も「最後の nudge から2分」を守れるよう、その分だけ新しい側に見なす。
    return typeof stored === 'number' && recentlyNudged(stored + NUDGE_PERSIST_INTERVAL_MS, nowMs);
  }

  async alarm(): Promise<void> {
    const nudgesAtStart = this.nudges;
    // 猶予は tick の開始時刻で測る（照会はこれより後に走るので、判定は早めに起きる側）。
    const tickStartMs = Date.now();
    const idleMinutes = idleMaxMinutes(this.env.SCHEDULER_IDLE_MAX_MINUTES);
    clearStaysOnMinuteTicks(this.ctx);
    // tick 中の nudge に加えて、直前の nudge の裏の書き込み（waitUntil）がまだ終わって
    // いないかもしれない間も延ばさない。
    const stillQuiet = async () => this.nudges === nudgesAtStart && !await this.nudgedRecently(tickStartMs);
    const idle: IdlePlan | undefined = idleMinutes <= 1 ? undefined : {
      plan: async (now) => {
        // この tick のジョブが「毎分のまま」と分かっていれば照会を流さない（読み取りを増やさない）。
        if (takeStaysOnMinuteTicks(this.ctx) !== null) return null;
        // nudge の猶予内ならどうせ延ばせないので、ここでも照会を流さない。視聴の生存通知のように
        // 書き込みが続く環境で、毎分の照会だけが上乗せされるのを防ぐ。照会中に来た nudge は
        // このあとの stillQuiet() が拾う。
        if (!await stillQuiet()) return null;
        const horizon = nextBoundary(now.getTime(), idleMinutes);
        const probe = await probeSchedulerWork(this.env.DB, now.getTime(), horizon, {
          xGateConfigured: xGateConfigured(this.env),
        });
        // DB のスイッチ（すぐ効く切り戻し）と環境変数の短い方。どちらかが毎分なら毎分。
        // 起床は照会した範囲（horizon）を越えない。
        return decideWakeWithSwitch(now.getTime(), probe, idleMinutes);
      },
      stillQuiet,
    };
    await runSchedulerTick(this.ctx.storage, (event) =>
      // scheduled() は ScheduledEvent (Event のサブクラス) を受け取る型だが、
      // 実際に読むのは .cron と .scheduledTime の2フィールドだけなので、
      // DO 経由で合成したイベントをそのまま渡している。ctx (DurableObjectState)
      // も ExecutionContext ではないが waitUntil を持つ同じ形なので同様に渡す。
      scheduled(
        event as unknown as ScheduledEvent,
        this.env,
        this.ctx as unknown as ExecutionContext,
      ), new Date(), idle);
  }

  /** Cron の見張りから呼ぶ自己修復。アラームが無いときだけ張る（延びたアラームは引き戻さない）。 */
  async ensureArmed(): Promise<void> {
    await ensureAlarmArmed(this.ctx.storage);
  }

  /**
   * 管理側の確認用（routes/hc-internal.ts）。アラームが無ければ張り、今の起床時刻を返す。
   * 延びたアラームは引き戻さない（ensureArmed と同じ）。
   */
  async armedAlarmAt(): Promise<number | null> {
    await ensureAlarmArmed(this.ctx.storage);
    return this.ctx.storage.getAlarm();
  }

  /** 管理側が受け付けを止めている期限（lib/hc-fence.ts）。止めていない・期限を過ぎたら null。 */
  async hcFenceUntil(): Promise<number | null> {
    const until = await this.ctx.storage.get<number>(HC_FENCE_STORAGE_KEY);
    return typeof until === 'number' && until > Date.now() ? until : null;
  }

  /** 受け付けを止める（期限つき）・解く（null）。期限は呼び出し側（routes/hc-internal.ts）が上限に収める。 */
  async setHcFence(untilMs: number | null): Promise<void> {
    if (untilMs === null) await this.ctx.storage.delete(HC_FENCE_STORAGE_KEY);
    else await this.ctx.storage.put(HC_FENCE_STORAGE_KEY, untilMs);
  }

  /** webhook・管理画面・LIFF 等の書き込みから呼ぶ。眠っていても次の分には起きる。 */
  async nudge(): Promise<void> {
    this.nudges++;
    const nowMs = Date.now();
    this.lastNudgeAt = nowMs;
    // 退避されても猶予を守れるよう storage にも残す。毎回書くと webhook ごとに書き込みが
    // 増えるので、前回の書き込みから NUDGE_PERSIST_INTERVAL_MS 以上たったときだけ書く
    // （storage の値は最大でその分だけ古いので、読む側 nudgedRecently がその分を足して判定する）。
    if (this.lastPersistedNudgeAt === null || nowMs - this.lastPersistedNudgeAt >= NUDGE_PERSIST_INTERVAL_MS) {
      await this.ctx.storage.put(LAST_NUDGE_KEY, nowMs);
      this.lastPersistedNudgeAt = nowMs;
    }
    await nudgeAlarm(this.ctx.storage);
  }
}

/**
 * webhook などの受信経路から安く叩ける自己修復エントリポイント。
 * TENANT_SCHEDULER バインディングが無い環境 (テストや移行途中など) でも
 * webhook 応答を止めないよう、内部で完結して例外を投げない。
 */
export async function ensureSchedulerArmed(env: {
  TENANT_SCHEDULER?: DurableObjectNamespace<TenantScheduler>;
}): Promise<void> {
  try {
    const ns = env.TENANT_SCHEDULER;
    if (!ns) return;
    const stub = ns.get(ns.idFromName(SCHEDULER_INSTANCE_NAME));
    // アイドル時はアラームが最大15分先に延びているので、「無ければ張る」ではなく
    // 「次の分まで引き戻す」。受信した出来事から作られた予約・シナリオを遅らせない。
    await stub.nudge();
  } catch (err) {
    // 自己修復チェックの失敗で webhook 応答を止めない。次のリクエストで
    // また同じチェックが走るので、一時的な失敗は自然にリトライされる。
    console.error('[TenantScheduler] self-heal check failed:', err);
  }
}
