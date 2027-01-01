import type { MiddlewareHandler } from 'hono';
import { shouldNudgeScheduler } from '../durable-objects/scheduler-wake.js';
import { ensureSchedulerArmed } from '../durable-objects/tenant-scheduler.js';
import type { Env } from '../index.js';

/**
 * 予約・シナリオ等を作り得るリクエストのあとに、スケジューラを次の分まで引き戻す
 * （何も無い環境は最大15分眠るため。durable-objects/scheduler-wake.ts）。
 * HEAD は GET と同じ扱い（Hono は HEAD で GET の処理を動かす）。
 */
const HC_INTERNAL_REFUSED = new Set([401, 404, 429]);

export const schedulerNudgeMiddleware: MiddlewareHandler<Env> = async (c, next) => {
  await next();
  const pathname = new URL(c.req.url).pathname;
  if (!shouldNudgeScheduler(c.req.method, pathname)) return;
  // 管理側だけが呼ぶ口（/internal/hc/*）が断った要求（署名が合わない・口が無い・断った数が上限を過ぎた）では起こさない。
  // この口は共通の回数の制限に数えないので、断るたびに起こすと、署名の無い要求が続く間スケジューラが毎分のままになる。
  // 正しい署名の要求（受け付けを止める・再開する）の後は、これまでどおり起こす。
  if (pathname.startsWith('/internal/hc/') && HC_INTERNAL_REFUSED.has(c.res.status)) return;
  try { c.executionCtx.waitUntil(ensureSchedulerArmed(c.env)); } catch { /* executionCtx の無いテスト等 */ }
};
