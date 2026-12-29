import { buildMessages } from './message-group.js';
import { extractFlexAltText } from '../utils/flex-alt-text.js';

/**
 * リマインダ配信処理 — cronトリガーで定期実行
 *
 * target_date + offset_minutes の時刻が現在時刻以前で
 * まだ配信されていないステップを配信する
 */

import {
  getDueReminderDeliveries,
  completeReminderIfDone,
  getFriendById,
  jstNow,
} from '@line-crm/db';
import type { LineClient, Message } from '@line-crm/line-sdk';
import { addJitter, sleep } from './stealth.js';
import { createBroadcastRetryKey } from './broadcast-retry-key.js';

/**
 * X-Line-Retry-Key for one reminder step of one registration.
 *
 * A registration (friend_reminders row) delivers each step at most once, so
 * the pair is enough — no time component. The key stays the same when the
 * cron retries a push whose response was lost (LINE accepted it, but nothing
 * was recorded), and when two overlapping cron runs both pick up the step:
 * LINE answers 409 to the second push instead of delivering it again.
 */
export function createReminderRetryKey(friendReminderId: string, reminderStepId: string): Promise<string> {
  return createBroadcastRetryKey('reminder-step', friendReminderId, reminderStepId);
}

export async function processReminderDeliveries(
  db: D1Database,
  lineClient: LineClient,
): Promise<void> {
  const now = jstNow();
  const dueReminders = await getDueReminderDeliveries(db, now);

  for (let i = 0; i < dueReminders.length; i++) {
    const fr = dueReminders[i];
    try {
      // ステルス: バースト回避のためランダム遅延
      if (i > 0) {
        await sleep(addJitter(50, 200));
      }

      const friend = await getFriendById(db, fr.friend_id);
      if (!friend || !friend.is_following) {
        continue;
      }

      // Resolve correct lineClient for this friend's account
      let deliveryClient = lineClient;
      const friendAccountId = (friend as unknown as Record<string, string | null>).line_account_id;
      if (friendAccountId) {
        const { getLineAccountById } = await import('@line-crm/db');
        const account = await getLineAccountById(db, friendAccountId);
        if (account) {
          const { LineClient: LC } = await import('@line-crm/line-sdk');
          deliveryClient = new LC(account.channel_access_token);
        }
      }

      for (const step of fr.steps) {
        const messages = buildMessages(step.message_type, step.message_content, buildMessage);
        const retryKey = await createReminderRetryKey(fr.id, step.id);
        await deliveryClient.pushMessage(friend.line_user_id, messages, retryKey);

        // Mark as delivered AFTER successful send (a 409 for an already
        // accepted retry key counts as success). Prefer a retried send over
        // silent message loss on crash — the retry key above makes LINE drop
        // the duplicate.
        // One batch: the delivery row and the log row land together, and the
        // log row is written only when THIS run inserted the delivery row, so
        // an overlapping cron run that also got here does not log twice.
        const lockId = crypto.randomUUID();
        const logId = crypto.randomUUID();
        await db.batch([
          db
            .prepare(`INSERT OR IGNORE INTO friend_reminder_deliveries (id, friend_reminder_id, reminder_step_id) VALUES (?, ?, ?)`)
            .bind(lockId, fr.id, step.id),
          // メッセージログに記録（この実行が配信記録を入れたときだけ）
          db
            .prepare(
              `INSERT INTO messages_log (id, friend_id, direction, message_type, content, source, created_at)
               SELECT ?, ?, 'outgoing', ?, ?, 'reminder', ?
               WHERE EXISTS (SELECT 1 FROM friend_reminder_deliveries WHERE id = ?)`,
            )
            .bind(logId, friend.id, step.message_type, step.message_content, jstNow(), lockId),
        ]);
      }

      // 全ステップ配信済みかチェック
      await completeReminderIfDone(db, fr.id, fr.reminder_id);
    } catch (err) {
      console.error(`リマインダ配信エラー (friend_reminder ${fr.id}):`, err);
    }
  }
}

function buildMessage(messageType: string, messageContent: string, altText?: string): Message {
  if (messageType === 'text') {
    return { type: 'text', text: messageContent };
  }
  if (messageType === 'image') {
    try {
      const parsed = JSON.parse(messageContent) as { originalContentUrl: string; previewImageUrl: string };
      return { type: 'image', originalContentUrl: parsed.originalContentUrl, previewImageUrl: parsed.previewImageUrl };
    } catch {
      return { type: 'text', text: messageContent };
    }
  }
  if (messageType === 'flex') {
    try {
      const contents = JSON.parse(messageContent);
      return { type: 'flex', altText: altText || extractFlexAltText(contents), contents };
    } catch {
      return { type: 'text', text: messageContent };
    }
  }
  return { type: 'text', text: messageContent };
}
