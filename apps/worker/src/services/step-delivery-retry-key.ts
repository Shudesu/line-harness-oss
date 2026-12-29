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
 * `previousLogId` is the latest messages_log row for this step (see
 * findPreviousStepDelivery). messages_log is written only after a successful
 * push, so it does not change between a failed attempt and its retry, but it
 * does once the step has really been delivered — a next_step_on_false jump
 * back to an earlier step therefore gets a new key and is not dropped by LINE.
 * A row id is used rather than a row count because log retention deletes old
 * rows, which would let a count return to an earlier value. The schedule
 * (next_delivery_at) is deliberately not part of the key: the cron may
 * re-schedule a step before retrying it (condition skips), and in elapsed mode
 * a revisit can land on the very same time.
 */
export function createStepDeliveryRetryKey(
  enrollmentId: string,
  stepId: string,
  previousLogId: string | null,
): Promise<string> {
  return createBroadcastRetryKey('scenario-step', enrollmentId, stepId, previousLogId ?? '');
}

/**
 * How far back an earlier delivery matters. LINE remembers a retry key for
 * 24 hours, so an older delivery cannot collide with the next one.
 *
 * Deliberately not a whole number of days: a log that crosses this bound
 * between a failed attempt and its retry changes the key. Day-based schedules
 * revisit a step at about 24h / 48h after the previous log, so the bound sits
 * away from both. Closing that gap for every schedule would need the key to be
 * stored with the enrollment.
 */
export const RETRY_KEY_LOOKBACK_MS = 47.5 * 60 * 60_000;

/**
 * Id of the latest recent outgoing messages_log row for this step and any of
 * the given friends. The time bound keeps the read to each friend's recent
 * messages (idx_messages_log_friend_direction_created), not the whole history.
 */
export async function findPreviousStepDelivery(
  db: D1Database,
  friendIds: string[],
  stepId: string,
  now: Date = new Date(),
): Promise<string | null> {
  // Same JST shape as messages_log.created_at, so a string compare is safe.
  const since = new Date(now.getTime() + 9 * 60 * 60_000 - RETRY_KEY_LOOKBACK_MS)
    .toISOString()
    .slice(0, 23);
  let latest: { id: string; created_at: string } | null = null;
  for (const friendId of new Set(friendIds)) {
    const row = await db
      .prepare(
        `SELECT id, created_at FROM messages_log
         WHERE friend_id = ? AND direction = 'outgoing' AND created_at >= ?
           AND scenario_step_id = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(friendId, since, stepId)
      .first<{ id: string; created_at: string }>();
    if (row && (!latest || row.created_at > latest.created_at)) latest = row;
  }
  return latest?.id ?? null;
}

/** Retry key for delivering `stepId` of `enrollmentId` now. */
export async function stepDeliveryRetryKeyFor(
  db: D1Database,
  enrollmentId: string,
  friendIds: string[],
  stepId: string,
): Promise<string> {
  const previous = await findPreviousStepDelivery(db, friendIds, stepId);
  return createStepDeliveryRetryKey(enrollmentId, stepId, previous);
}
