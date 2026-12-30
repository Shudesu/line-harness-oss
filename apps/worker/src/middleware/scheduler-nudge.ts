import type { MiddlewareHandler } from 'hono';
import { shouldNudgeScheduler } from '../durable-objects/scheduler-wake.js';
import { ensureSchedulerArmed } from '../durable-objects/tenant-scheduler.js';
import type { Env } from '../index.js';

/**
 * 予約・シナリオ等を作り得るリクエストのあとに、スケジューラを次の分まで引き戻す
 * （何も無い環境は最大15分眠るため。durable-objects/scheduler-wake.ts）。
 * HEAD は GET と同じ扱い（Hono は HEAD で GET の処理を動かす）。
 */
export const schedulerNudgeMiddleware: MiddlewareHandler<Env> = async (c, next) => {
  await next();
  if (!shouldNudgeScheduler(c.req.method, new URL(c.req.url).pathname)) return;
  try { c.executionCtx.waitUntil(ensureSchedulerArmed(c.env)); } catch { /* executionCtx の無いテスト等 */ }
};
