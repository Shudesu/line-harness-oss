import type { Context, Next } from 'hono';
import type { Env } from '../index.js';
import { SCHEDULER_INSTANCE_NAME } from '../durable-objects/tenant-scheduler.js';

/**
 * 管理側（The Harness Cloud の制御プレーン）が、使っていない環境を休ませる直前に「受け付けを止める」ための仕組み。
 *
 * 休ませる手順は「止める → 今の溜まりと次の仕事を聞く → プログラムを置き換える」。置き換えは全部の場所で同時には
 * 切り替わらないので、止めずに聞くと、聞いた後に古い場所で受け付けた仕事（ステップ配信の予約など）を、
 * 管理側が知らないまま休ませてしまう。
 *
 * - 止めている間は、管理側の口（/internal/hc/*）以外の要求すべてに 503 と印のヘッダを返す。何も処理しない。
 *   The Harness Cloud の入口は、この印の付いた応答を受けた LINE の Webhook を管理側に預け、後で届け直す。
 * - 止めた時刻の期限は、定期ジョブ用の Durable Object の storage に置く（プログラムの置き換えと違い、場所ごとのずれが無い）。
 * - 置き換えの途中は、「このプログラムは元のまま（または元へ戻した後）なのに、Durable Object だけが管理側の
 *   預かり用のプログラムのクラスで動いている」時間がある。そのクラスには hcFenceUntil / setHcFence が無いので、
 *   呼び出しは失敗する。そのときは、預かり用のクラスが持つ口（fetch。同じ storage を読み書きする）に聞く。
 *   これが無いと、(1) 止めている最中に古い場所のプログラムが「止めていない」と見て受け付けを再開し、
 *   (2) 眠らせるのをやめて元へ戻した後の「再開」が storage に届かず、Durable Object が元のクラスに戻った時点で
 *   残っていた期限がまた効く（The Harness Cloud の7回目の試験で、元へ戻した環境が3分間すべて 503 だった）。
 * - 期限が来たら、誰も何もしなくても受け付けを再開する（管理側が落ちても、止まったままにならない）。
 * - ADMIN_SSO_SECRET の無い環境（セルフホスト等）では、この仕組みそのものが無い（確認もしない）。
 */
export const HC_FENCE_KEY = 'hc:fenceUntil';
/** 止めていられる長さの上限と既定。 */
export const HC_FENCE_MAX_MS = 10 * 60_000;
export const HC_FENCE_DEFAULT_MS = 5 * 60_000;
/**
 * 実行単位ごとに、止まっているかの確認結果を覚えておく時間。要求のたびに Durable Object を呼ばないため。
 * 止めた直後は、この時間だけ古い結果で受け付ける実行単位があり得る。管理側は settleMs だけ待ってから聞く。
 */
export const HC_FENCE_CACHE_MS = 15_000;
/**
 * 止める直前に受け付けた要求が、応答の後ろ（waitUntil）で書き込みを終えるまでの上限（およそ30秒。
 * durable-objects/scheduler-wake.ts が、同じ上限を前提に「直後は空に見える」ことへ備えている）。
 * リンクを踏んだ後のシナリオ登録などが、ここで予約（ステップ配信）を作る。
 */
export const HC_FENCE_BACKGROUND_MS = 30_000;
/**
 * 管理側が、止めてから聞くまでに待つ時間: 覚え書きの時間（古い結果で受け付ける実行単位が残る間）＋
 * その最後に受け付けた要求が後ろの書き込みを終える分＋余裕。これより早く聞くと、聞いた後に予約が増え、
 * 管理側が知らないまま休ませてしまう。
 *
 * 覆えない場合（残る制約）: 止める前に受け付けた要求が、この待ちより長く応答を返さずに走り続け、聞いた後に予約を書く場合
 * （本文をゆっくり送り続ける相手など）。受け付け済みの要求は実行単位ごとにしか数えられず、全部の場所の分を待つ手段が無い。
 * 管理側は、長く使われていない環境だけを休ませ、次の仕事が無くても決まった日数で起こして聞き直す。
 */
export const HC_FENCE_SETTLE_MS = HC_FENCE_CACHE_MS + HC_FENCE_BACKGROUND_MS + 5_000;
/**
 * 止める長さの下限。管理側は settleMs だけ待ってから聞くので、それより短く止めると、聞く時にはもう再開している。
 * 待ちに、聞く往復の分の余裕を足す。
 */
export const HC_FENCE_MIN_MS = HC_FENCE_SETTLE_MS + 10_000;
/** 止めている間の応答に付ける印。The Harness Cloud の入口が見る（預かり用のプログラムの応答と同じ名前）。 */
export const HC_FENCE_MARK_HEADER = 'X-HC-Escrow';
/** 印の値。預かり用のプログラム（値は '1'）と区別できるようにする（管理側が「どこに届いたか」を数えるとき）。 */
export const HC_FENCE_MARK_VALUE = 'fenced';

/**
 * 管理側の預かり用のプログラムの Durable Object が持つ口（The Harness Cloud: src/hibernation-escrow-worker.ts）。
 *   GET → { fencedUntil: 期限のミリ秒 | null }、PUT（本文は期限のミリ秒。0 は解く）→ 書いた後の { fencedUntil }
 * 答えには、預かり用のプログラムの印（X-HC-Escrow: 1）が付く。印の無い答えは信じない。
 */
const HC_FENCE_PLACEHOLDER_URL = 'https://hc-escrow.internal/__hc/fence';
const HC_FENCE_PLACEHOLDER_MARK = '1';

type SchedulerNamespace = NonNullable<Env['Bindings']['TENANT_SCHEDULER']>;
const schedulerOf = (ns: SchedulerNamespace) => ns.get(ns.idFromName(SCHEDULER_INSTANCE_NAME));

/** 預かり用のクラスの口に聞く（write を渡せば書く）。答えたのが預かり用のクラスでない・形が違うときは投げる。 */
async function viaPlaceholder(ns: SchedulerNamespace, write?: number | null): Promise<number | null> {
  const res = await schedulerOf(ns).fetch(HC_FENCE_PLACEHOLDER_URL, write === undefined ? undefined : { method: 'PUT', body: String(write ?? 0) });
  if (!res.ok || res.headers.get(HC_FENCE_MARK_HEADER) !== HC_FENCE_PLACEHOLDER_MARK) {
    await res.body?.cancel();
    throw new Error('hc-fence: the scheduler did not answer');
  }
  const body = await res.json().catch(() => null) as { fencedUntil?: unknown } | null;
  const until = body?.fencedUntil;
  if (!body || !(until === null || (typeof until === 'number' && Number.isSafeInteger(until)))) throw new Error('hc-fence: unexpected answer');
  return until;
}

/** 止めている期限を storage から読む。止めていなければ null。読めなければ投げる。 */
export async function readHcFence(ns: SchedulerNamespace): Promise<number | null> {
  try {
    return await schedulerOf(ns).hcFenceUntil();
  } catch {
    return viaPlaceholder(ns);
  }
}

/** 止める（期限）・解く（null）を storage に書く。書けたと確かめられなければ投げる（呼ぶ側は成功で答えない）。 */
export async function writeHcFence(ns: SchedulerNamespace, untilMs: number | null): Promise<void> {
  try {
    await schedulerOf(ns).setHcFence(untilMs);
    return;
  } catch { /* 預かり用のクラスの口へ */ }
  if ((await viaPlaceholder(ns, untilMs)) !== untilMs) throw new Error('hc-fence: not stored');
}

let remembered: { until: number; checkedAt: number } | null = null;
/** 確認の最中の1本。覚え書きが切れた瞬間に同時に来た要求は、これを待つ（要求の数だけ Durable Object を呼ばない）。 */
let checking: Promise<number> | null = null;
export function resetHcFenceMemoForTest(): void { remembered = null; checking = null; }
/** この実行単位の覚え書きを、今の値で上書きする（止めた・解いた直後に、自分だけは古い結果を使わない）。 */
export function rememberHcFence(until: number, now: number = Date.now()): void { remembered = { until, checkedAt: now }; }

/**
 * 受け付けを止めている期限（ミリ秒）。止めていなければ 0。
 * 確かめられないときは受け付ける側に倒す（0）。ただし、この実行単位が「まだ先の期限」を知っているなら、その期限までは
 * 止めたままにする（止めたと分かっているのに、確かめられないだけで受け付けを再開しない）。
 */
export async function hcFenceUntil(env: Env['Bindings'], now: number = Date.now()): Promise<number> {
  if (typeof env.ADMIN_SSO_SECRET !== 'string' || !env.ADMIN_SSO_SECRET || !env.TENANT_SCHEDULER) return 0;
  if (remembered && now - remembered.checkedAt < HC_FENCE_CACHE_MS && now >= remembered.checkedAt) return remembered.until;
  if (checking) return checking;
  const ns = env.TENANT_SCHEDULER;
  const before = remembered;
  checking = (async () => {
    let until: number;
    try {
      until = (await readHcFence(ns)) ?? 0;
    } catch (err) {
      console.error('[hc-fence] check failed:', err instanceof Error ? err.name : 'unknown');
      until = remembered && remembered.until > now ? remembered.until : 0;
    }
    // 読んでいる間に、この実行単位が止めた・解いた（rememberHcFence）なら、そちらが新しい。読んだ値で上書きしない。
    if (remembered !== before && remembered) return remembered.until;
    remembered = { until, checkedAt: now };
    return until;
  })().finally(() => { checking = null; });
  return checking;
}

export async function hcFenceMiddleware(c: Context<Env>, next: Next): Promise<Response | void> {
  if (new URL(c.req.url).pathname.startsWith('/internal/hc/')) return next();
  const now = Date.now();
  if ((await hcFenceUntil(c.env, now)) > now) {
    return new Response('', { status: 503, headers: { 'Retry-After': '5', 'Cache-Control': 'no-store', [HC_FENCE_MARK_HEADER]: HC_FENCE_MARK_VALUE } });
  }
  return next();
}
