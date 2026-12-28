import { createBroadcastRetryKey } from './broadcast-retry-key.js';

/**
 * X-Line-Retry-Key for one scenario step delivery.
 *
 * When LINE accepts a push but the response is lost (5xx / timeout), the
 * enrollment stays 'delivering', recoverStuckDeliveries() puts it back to
 * 'active', and the cron pushes the same step again. With a key that is
 * stable across those retries LINE answers 409 instead of delivering twice.
 *
 * The cron (processStepDeliveries) and the instant first-step push
 * (pushImmediateFirstStep) must derive the SAME key: a failed instant push
 * releases its claim and the cron takes the step over.
 *
 * `priorDeliveries` is how many times this step was already logged as sent to
 * the friend (see countLoggedStepDeliveries). messages_log is written only
 * after a successful push, so it does not move between a failed attempt and
 * its retry, but it does move once the step has really been delivered — a
 * next_step_on_false jump back to an earlier step therefore gets a new key
 * and is not dropped by LINE. The schedule (next_delivery_at) is deliberately
 * not part of the key: the cron may re-schedule a step before retrying it
 * (condition skips), and in elapsed mode a revisit can land on the very same
 * time.
 */
export function createStepDeliveryRetryKey(
  enrollmentId: string,
  stepId: string,
  priorDeliveries: number,
): Promise<string> {
  return createBroadcastRetryKey('scenario-step', enrollmentId, stepId, String(priorDeliveries));
}

/** Outgoing messages_log rows for this step and any of the given friends. */
export async function countLoggedStepDeliveries(
  db: D1Database,
  friendIds: string[],
  stepId: string,
): Promise<number> {
  const ids = [...new Set(friendIds)];
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages_log
       WHERE friend_id IN (${ids.map(() => '?').join(', ')})
         AND scenario_step_id = ? AND direction = 'outgoing'`,
    )
    .bind(...ids, stepId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** Retry key for delivering `stepId` of `enrollmentId` now. */
export async function stepDeliveryRetryKeyFor(
  db: D1Database,
  enrollmentId: string,
  friendIds: string[],
  stepId: string,
): Promise<string> {
  const prior = await countLoggedStepDeliveries(db, friendIds, stepId);
  return createStepDeliveryRetryKey(enrollmentId, stepId, prior);
}
