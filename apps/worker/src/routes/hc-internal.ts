import { createAuthorizedRouter } from '../middleware/authorized-router.js';
import type { Context } from 'hono';
import type { Env } from '../index.js';
import { verifyHcInternal } from '../lib/hc-internal-signature.js';
import { spendHcInternalReject } from '../middleware/rate-limit.js';
import { probeQuiescence } from '../durable-objects/scheduler-probe.js';
import { SCHEDULER_INSTANCE_NAME } from '../durable-objects/tenant-scheduler.js';
import { xGateConfigured } from '../services/x-gate-client.js';
import { HC_FENCE_DEFAULT_MS, HC_FENCE_MAX_MS, HC_FENCE_MIN_MS, HC_FENCE_SETTLE_MS, rememberHcFence, writeHcFence } from '../lib/hc-fence.js';

/**
 * 管理側（The Harness Cloud の制御プレーン）だけが呼ぶ口。
 *
 *   GET    /internal/hc/quiesce   今の溜まり・次の仕事・スケジューラのアラーム（読むだけ）
 *   POST   /internal/hc/fence     受け付けを止める（期限つき。lib/hc-fence.ts）
 *   DELETE /internal/hc/fence     受け付けを再開する
 *
 * 返すのは時刻と真偽だけ。お客様のデータ（友だち・メッセージ・設定の値）は返さない。
 *
 * - pendingNow / nextDueAt: 今すぐ処理すべき溜まりがあるか、次に時刻の来る仕事はいつか。
 *   スケジューラが「次はいつ起きればよいか」を決めるのと同じ照会（scheduler-probe.ts）を、
 *   先の方（horizonAt）まで見て答える。horizonAt より先は見ていない。使っていない環境を休ませてよいかの判断に使われる。
 * - scheduler.armed / scheduler.alarmAt: 定期ジョブ用の Durable Object にアラームが張られているか。
 *   張られていなければ、この呼び出しで張る（webhook や Cron の自己修復と同じ）。置き直した直後に
 *   「スケジューラが本当に動き出したか」を、応答で確かめられるようにするためのもの。
 *
 * 認証は ADMIN_SSO_SECRET の HMAC（lib/hc-internal-signature.ts）。秘密が無い環境
 * （セルフホスト等）では、この口そのものが無い（404）。管理者セッションは発行しない。
 */
export const hcInternal = createAuthorizedRouter<Env>();

/**
 * 署名を確かめる。合っていれば null（先へ進む）。合わなければ、その送信元の「断った回数」を1つ数えて断る。
 *
 * この口は共通の回数制限（rateLimitMiddleware）では数えない。共通の制限は送信元ごとに全部の要求を数えるので、
 * 同じ1分にほかの要求が多いと、正しい署名で来た管理側の要求（受け付けを止める・休ませてよいかを聞く・再開する）まで
 * 429 で断ってしまう。再開を断ると、期限が切れるまで環境は 503 を返し続ける。
 * ここでは先に署名を確かめ（保存領域は読まない）、断った分だけを数える。数が上限に達した送信元には 429 を返すが、
 * 正しい署名の要求は、その後も通る。
 */
async function refuseUnsigned(c: Context<Env>): Promise<Response | null> {
  const verdict = await verifyHcInternal(c.env.ADMIN_SSO_SECRET, c.req.raw);
  if (verdict === 'ok') return null;
  const spent = spendHcInternalReject(c);
  if (!spent.ok) {
    return c.json({ success: false, error: 'Too many requests. Please try again later.' }, { status: 429, headers: { 'Retry-After': String(spent.retryAfter) } });
  }
  if (verdict === 'not_configured') return c.json({ success: false, error: 'Not found' }, 404);
  return c.json({ success: false, error: 'Unauthorized' }, 401);
}

/**
 * 次の仕事を探す範囲（35日先まで）。これより先は見ていないので、nextDueAt が null のときも
 * 「horizonAt までは仕事が無い」という意味でしかない。管理側は horizonAt までに起こして聞き直す。
 * 長くするほど、未来の予約・リマインドを多く読む（scheduler-probe.ts の probeQuiescence）。
 */
export const QUIESCE_HORIZON_MS = 35 * 86_400_000;

hcInternal.get('/internal/hc/quiesce', async (c) => {
  const refused = await refuseUnsigned(c);
  if (refused) return refused;

  const now = Date.now();
  const horizonAt = now + QUIESCE_HORIZON_MS;
  // 照会に失敗したら「溜まりがある」に倒す（休ませない側）。
  let pendingNow = true;
  let nextDueAt: number | null = null;
  let probed = false;
  try {
    const probe = await probeQuiescence(c.env.DB, now, horizonAt, { xGateConfigured: xGateConfigured(c.env) });
    pendingNow = probe.pendingNow;
    nextDueAt = probe.nextDueAt;
    probed = true;
  } catch (err) {
    console.error('[hc-internal] scheduler probe failed:', err instanceof Error ? err.name : 'unknown');
  }

  let alarmAt: number | null = null;
  try {
    const ns = c.env.TENANT_SCHEDULER;
    if (ns) alarmAt = await ns.get(ns.idFromName(SCHEDULER_INSTANCE_NAME)).armedAlarmAt();
  } catch (err) {
    console.error('[hc-internal] scheduler alarm check failed:', err instanceof Error ? err.name : 'unknown');
  }

  c.header('Cache-Control', 'no-store');
  return c.json({
    version: 1,
    checkedAt: now,
    horizonAt,
    probed,
    pendingNow,
    nextDueAt,
    scheduler: { armed: typeof alarmAt === 'number', alarmAt },
  });
});

/**
 * 受け付けを止める。本文 `{ "seconds": 60〜600 }`（省略時 300。下限は、管理側が聞くまでに待つ settleMs より長く止めるため）。期限が来れば、何もしなくても再開する。
 * 返す settleMs は、止めてから「今の溜まり」を聞くまでに待つべき時間（lib/hc-fence.ts の HC_FENCE_SETTLE_MS）。
 * 既に止めている場合は、期限を新しい値に置き換える（延ばすだけでなく、短くもできる）。管理側は、最初は短く止め、
 * プログラムを置き換える直前に、置き換えが行き渡るまでを覆う長さへ延ばす。
 */
/** 期限の読み書きが保存領域に届かなかった。印（X-HC-Escrow）は付けない — 止めている最中の 503 と区別する。 */
const notStored = (c: Context<Env>) => {
  c.header('Cache-Control', 'no-store');
  c.header('Retry-After', '5');
  return c.json({ success: false, error: 'Fence not stored' }, 503);
};

hcInternal.post('/internal/hc/fence', async (c) => {
  const refused = await refuseUnsigned(c);
  if (refused) return refused;
  const ns = c.env.TENANT_SCHEDULER;
  if (!ns) return c.json({ success: false, error: 'Not found' }, 404);
  const body = await c.req.json<{ seconds?: unknown }>().catch(() => ({} as { seconds?: unknown }));
  const asked = body.seconds === undefined ? HC_FENCE_DEFAULT_MS / 1000 : body.seconds;
  if (typeof asked !== 'number' || !Number.isInteger(asked) || asked < HC_FENCE_MIN_MS / 1000 || asked > HC_FENCE_MAX_MS / 1000) {
    return c.json({ success: false, error: 'Bad request' }, 400);
  }
  const now = Date.now();
  const fencedUntil = now + asked * 1000;
  // 期限が保存領域に書けたと確かめられなければ、成功で答えない（管理側は「止まっていない」として扱う）。
  try {
    await writeHcFence(ns, fencedUntil);
  } catch {
    return notStored(c);
  }
  rememberHcFence(fencedUntil, now);
  c.header('Cache-Control', 'no-store');
  return c.json({ version: 1, checkedAt: now, fencedUntil, settleMs: HC_FENCE_SETTLE_MS });
});

hcInternal.delete('/internal/hc/fence', async (c) => {
  const refused = await refuseUnsigned(c);
  if (refused) return refused;
  const ns = c.env.TENANT_SCHEDULER;
  if (!ns) return c.json({ success: false, error: 'Not found' }, 404);
  const now = Date.now();
  // 保存領域から消せたと確かめられなければ、成功で答えない（管理側は頼み直す）。プログラムを置き換えた直後は、
  // 常駐処理だけが前のクラスで動いていて、届かないことがある（lib/hc-fence.ts）。
  try {
    await writeHcFence(ns, null);
  } catch {
    return notStored(c);
  }
  rememberHcFence(0, now);
  c.header('Cache-Control', 'no-store');
  return c.json({ version: 1, checkedAt: now, fencedUntil: null });
});
