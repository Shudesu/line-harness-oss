import { createAuthorizedRouter } from '../middleware/authorized-router.js';
import { validateMessageContent, parseMessageGroup, packMessageItems } from '@line-crm/shared';
import { buildMessages } from '../services/message-group.js';
import { BroadcastDeliveryError } from '../services/broadcast-delivery-error.js';
import { Hono } from 'hono';
import {
  getBroadcasts,
  getBroadcastById,
  createBroadcast,
  updateBroadcast,
  deleteBroadcast,
} from '@line-crm/db';
import type { Broadcast as DbBroadcast, BroadcastMessageType, BroadcastTargetType } from '@line-crm/db';
import { LineClient } from '@line-crm/line-sdk';
import { processBroadcastSend, buildMessage, processQueuedBroadcasts } from '../services/broadcast.js';
import { BroadcastSenderError, resolveBroadcastSender } from '../services/broadcast-sender.js';
import { LinePlanQuotaError } from '../services/quota-alert.js';
import {
  getQuotaUsage,
  wouldExceedMonthlyQuota,
  estimateSendAudience,
  personalizedAudienceFilter,
  personalizedAudienceCount,
  quotaConfig,
  monthStartJst,
} from '../services/quota.js';
import { computeDedupBroadcastPreview } from '../services/dedup-broadcast.js';
import { processSegmentSend } from '../services/segment-send.js';
import type { SegmentCondition } from '../services/segment-query.js';
import { countSegmentAudience, parseSavedSegmentConditions, savedSegmentAudience } from '../services/saved-segment.js';
import { getLineAccountById } from '@line-crm/db';
import type { Env } from '../index.js';
import {
  assertNoUnresolvedBroadcastVariables,
  getUnsupportedBroadcastVariables,
  hasRecipientVariables,
  renderBroadcastMessageContent,
} from '../services/render-message.js';

const broadcasts = createAuthorizedRouter<Env>();

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function unsupportedVariablesError(content: string): string | null {
  const unsupported = getUnsupportedBroadcastVariables(content);
  return unsupported.length > 0
    ? `Unsupported broadcast variables: ${unsupported.map((v) => `{{${v}}}`).join(', ')}`
    : null;
}

/**
 * Parse a D1 JSON-array column. Returns:
 *   - null if the column is null/undefined/empty string or parse fails
 *   - the value as-is if already an array (some D1 drivers auto-parse JSON columns)
 *   - the parsed array if the JSON is a valid string-array
 *   - null if parsed JSON is not an array (e.g., object, scalar)
 */
function parseJsonArray(s: unknown): string[] | null {
  if (!s) return null;
  if (Array.isArray(s)) return s as string[];
  if (typeof s !== 'string') return null;
  try {
    const parsed = JSON.parse(s);
    return Array.isArray(parsed) ? (parsed as string[]) : null;
  } catch {
    return null;
  }
}

function parseJsonObject(s: unknown): Record<string, unknown> | null {
  if (!s) return null;
  if (typeof s === 'object') return s as Record<string, unknown>;
  if (typeof s !== 'string') return null;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

type CreateBroadcastBody = {
  title: string;
  messageType: BroadcastMessageType;
  messageContent: string;
  targetType: BroadcastTargetType;
  targetTagId?: string | null;
  scheduledAt?: string | null;
  lineAccountId?: string | null;
  altText?: string | null;
  accountIds?: string[];
  dedupPriority?: string[];
  trackLinks?: boolean;
};

// Claiming a reservation rewrites scheduled_at as UTC ISO (claimScheduledBroadcast),
// so a replayed create must match by instant, not by the original spelling.
function sameScheduledAt(stored: string | null, requested: string | null): boolean {
  if (stored === requested) return true;
  if (stored === null || requested === null) return false;
  return Date.parse(stored) === Date.parse(requested);
}

function sameCreateRequest(existing: DbBroadcast, body: CreateBroadcastBody): boolean {
  const existingAccountIds = parseJsonArray(existing.account_ids) ?? [];
  const existingPriority = parseJsonArray(existing.dedup_priority) ?? [];
  return existing.title === body.title
    && existing.message_type === body.messageType
    && existing.message_content === body.messageContent
    && existing.target_type === body.targetType
    && existing.target_tag_id === (body.targetTagId ?? null)
    && sameScheduledAt(existing.scheduled_at, body.scheduledAt ?? null)
    && (existing.line_account_id ?? null) === (body.lineAccountId ?? null)
    && (existing.alt_text ?? null) === (body.altText ?? null)
    && JSON.stringify(existingAccountIds) === JSON.stringify(body.accountIds ?? [])
    && JSON.stringify(existingPriority) === JSON.stringify(body.dedupPriority ?? [])
    && existing.track_links === (body.trackLinks === false ? 0 : 1);
}

function serializeBroadcast(row: DbBroadcast) {
  const r = row as unknown as Record<string, unknown>;
  return {
    id: row.id,
    title: row.title,
    messageType: row.message_type,
    messageContent: row.message_content,
    targetType: row.target_type,
    targetTagId: row.target_tag_id,
    status: row.status,
    scheduledAt: row.scheduled_at,
    sentAt: row.sent_at,
    totalCount: row.total_count,
    successCount: row.success_count,
    lineRequestId: r.line_request_id || null,
    aggregationUnit: r.aggregation_unit || null,
    lineAccountId: r.line_account_id || null,
    // A segment send is stored with target_type='all' (the recipient set is
    // resolved from these conditions, not from the table), so without this
    // field a caller reading history cannot tell it apart from a real
    // send-to-everyone. Note tag sends over 500 recipients also carry a
    // tag_exists marker here — target_type stays 'tag' for those.
    segmentConditions: parseJsonObject(r.segment_conditions),
    accountIds: parseJsonArray(r.account_ids),
    dedupPriority: parseJsonArray(r.dedup_priority),
    failedAccountIds: parseJsonArray(r.failed_account_ids),
    // 046 以前の行/未マイグレーション環境では undefined → 従来挙動 (ON) 扱い
    trackLinks: row.track_links === undefined ? true : row.track_links !== 0,
    // 直近の送信失敗理由 (クォータ不足ガード等)。送信成功で null に戻る。
    lastError: (r.last_error as string | undefined) ?? null,
    createdAt: row.created_at,
  };
}

// GET /api/broadcasts - list all
broadcasts.get('/api/broadcasts', async (c) => {
  try {
    const lineAccountId = c.req.query('lineAccountId');
    const items = await getBroadcasts(c.env.DB, lineAccountId || undefined);
    return c.json({ success: true, data: items.map(serializeBroadcast) });
  } catch (err) {
    console.error('GET /api/broadcasts error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/broadcasts/:id - get single
broadcasts.get('/api/broadcasts/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const broadcast = await getBroadcastById(c.env.DB, id);

    if (!broadcast) {
      return c.json({ success: false, error: 'Broadcast not found' }, 404);
    }

    return c.json({ success: true, data: serializeBroadcast(broadcast) });
  } catch (err) {
    console.error('GET /api/broadcasts/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/broadcasts/:id/preview-count — 送信前の対象人数を計算する。
// draft 状態の broadcast に対し、send 確認モーダルで「対象 X人」を表示するために使う。
// target_type ごとに使う SQL を切り替える。total_count は send 後にしか入らないので、
// このエンドポイントが「送ったらこの人数」を返す唯一の手段。
broadcasts.get('/api/broadcasts/:id/preview-count', async (c) => {
  try {
    const id = c.req.param('id');
    const broadcast = await getBroadcastById(c.env.DB, id);
    if (!broadcast) {
      return c.json({ success: false, error: 'Broadcast not found' }, 404);
    }

    const raw = broadcast as unknown as Record<string, unknown>;
    let count = 0;
    let perAccount: Array<{ accountId: string; sendCount: number }> | undefined;

    const segmentAudience = savedSegmentAudience(broadcast);
    if (segmentAudience) {
      count = (await countSegmentAudience(c.env.DB, broadcast, segmentAudience)).total;
    } else if (broadcast.target_type === 'multi-account-dedup') {
      const accountIds = parseJsonArray(raw.account_ids) ?? [];
      const dedupPriority = parseJsonArray(raw.dedup_priority) ?? [];
      const preview = await computeDedupBroadcastPreview(
        c.env.DB,
        accountIds,
        dedupPriority,
        broadcast.target_tag_id ?? null,
      );
      // /send パスと同じく inactive/missing アカウントを除外して、実送信数の見積りを返す。
      // 同時に per-account breakdown も返して confirm modal に表示できるようにする。
      const { getLineAccountById } = await import('@line-crm/db');
      let active = 0;
      const breakdown: Array<{ accountId: string; sendCount: number }> = [];
      for (const a of preview.perAccount) {
        const account = await getLineAccountById(c.env.DB, a.accountId);
        if (account && account.is_active) {
          active += a.recipients.length;
          breakdown.push({ accountId: a.accountId, sendCount: a.recipients.length });
        }
      }
      count = active;
      perAccount = breakdown;
    } else if (broadcast.target_type === 'tag' && broadcast.target_tag_id) {
      count = (await estimateSendAudience(c.env.DB, broadcast)) ?? 0;
    } else if (broadcast.target_type === 'all') {
      const accountId = (raw.line_account_id as string | null) || null;
      const sql = accountId
        ? `SELECT COUNT(*) AS cnt FROM friends WHERE is_following = 1 AND line_account_id = ?`
        : `SELECT COUNT(*) AS cnt FROM friends WHERE is_following = 1`;
      const binds: unknown[] = accountId ? [accountId] : [];
      const row = await c.env.DB.prepare(sql).bind(...binds).first<{ cnt: number }>();
      count = row?.cnt ?? 0;
    }

    return c.json({ success: true, data: { count, perAccount } });
  } catch (err) {
    console.error('GET /api/broadcasts/:id/preview-count error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/broadcasts/:id/per-account-stats — multi-account-dedup などで
// アカウント別の配信数 + insight 内訳を返す。
//
// 返り値:
//   data: [{
//     accountId, accountName,
//     sent: number,                    // messages_log での実送信数
//     uniqueImpression: number | null, // LINE Insight (アカ token で個別 fetch)
//     uniqueClick: number | null,
//   }]
//
// insight は live で各アカウントの token を使って LINE API を叩く (sent and aggregation_unit 必須)。
// キャッシュしない (broadcast_insights は集計値しか持たない設計のため)。
broadcasts.get('/api/broadcasts/:id/per-account-stats', async (c) => {
  try {
    const id = c.req.param('id');
    const broadcast = await getBroadcastById(c.env.DB, id);
    if (!broadcast) {
      return c.json({ success: false, error: 'Broadcast not found' }, 404);
    }

    const raw = broadcast as unknown as Record<string, unknown>;
    const aggregationUnit = (raw.aggregation_unit as string | null) || null;

    // 対象アカウントリスト: dedup なら account_ids JSON、それ以外なら line_account_id 単独
    let accountIds: string[];
    if (broadcast.target_type === 'multi-account-dedup') {
      accountIds = parseJsonArray(raw.account_ids) ?? [];
    } else {
      const single = (raw.line_account_id as string | null) || null;
      accountIds = single ? [single] : [];
    }

    if (accountIds.length === 0) {
      return c.json({ success: true, data: [] });
    }

    // sent 数: messages_log の line_account_id (送信時固定) で GROUP BY する。
    // 旧データ (032 migration 前) は ml.line_account_id=NULL なので、その場合だけ
    // friends.line_account_id にフォールバックする (best-effort、現在のアカウント帰属で集計)。
    const placeholders = accountIds.map(() => '?').join(',');
    const sentRes = await c.env.DB.prepare(
      `SELECT COALESCE(ml.line_account_id, f.line_account_id) AS account_id, COUNT(*) AS sent
       FROM messages_log ml
       INNER JOIN friends f ON f.id = ml.friend_id
       WHERE ml.broadcast_id = ? AND ml.direction = 'outgoing'
         AND COALESCE(ml.line_account_id, f.line_account_id) IN (${placeholders})
       GROUP BY COALESCE(ml.line_account_id, f.line_account_id)`,
    ).bind(id, ...accountIds).all<{ account_id: string; sent: number }>();
    const sentMap = new Map<string, number>();
    for (const r of sentRes.results ?? []) sentMap.set(r.account_id, r.sent);

    // アカウント名
    const metaRes = await c.env.DB.prepare(
      `SELECT id, name FROM line_accounts WHERE id IN (${placeholders})`,
    ).bind(...accountIds).all<{ id: string; name: string }>();
    const nameMap = new Map<string, string>();
    for (const r of metaRes.results ?? []) nameMap.set(r.id, r.name);

    // insight: status='sent' かつ aggregation_unit がある場合だけ live fetch する。
    // 各アカウントの LINE API call は 3-5 秒かかるので、Promise.all で並列化して
    // 4 アカ夢中なら ~5 秒、シリアルだと ~20 秒の差。Worker / browser timeout 回避用。
    const insightMap = new Map<string, { uniqueImpression: number | null; uniqueClick: number | null }>();
    if (broadcast.status === 'sent' && aggregationUnit && broadcast.sent_at) {
      const sentDate = broadcast.sent_at.slice(0, 10).replace(/-/g, '');
      const { getLineAccountById } = await import('@line-crm/db');
      await Promise.all(
        accountIds.map(async (aid) => {
          const account = await getLineAccountById(c.env.DB, aid);
          if (!account) return;
          try {
            const client = new LineClient(account.channel_access_token);
            const response = await client.getUnitInsight(aggregationUnit, sentDate, sentDate) as Record<string, unknown>;
            const messages = response.messages as Array<Record<string, unknown>> | undefined;
            const overview = messages?.[0] || {};
            insightMap.set(aid, {
              uniqueImpression: (overview.uniqueImpression as number) ?? null,
              uniqueClick: (overview.uniqueClick as number) ?? null,
            });
          } catch (err) {
            console.error(`[per-account-stats] account ${aid} insight failed:`, err);
          }
        }),
      );
    }

    const result = accountIds.map((aid) => ({
      accountId: aid,
      accountName: nameMap.get(aid) ?? aid,
      sent: sentMap.get(aid) ?? 0,
      uniqueImpression: insightMap.get(aid)?.uniqueImpression ?? null,
      uniqueClick: insightMap.get(aid)?.uniqueClick ?? null,
    }));

    return c.json({ success: true, data: result });
  } catch (err) {
    console.error('GET /api/broadcasts/:id/per-account-stats error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/broadcasts - create
broadcasts.post('/api/broadcasts', async (c) => {
  try {
    const body = await c.req.json<CreateBroadcastBody>();
    const idempotencyKey = c.req.header('Idempotency-Key')?.trim();

    if (idempotencyKey && !UUID_PATTERN.test(idempotencyKey)) {
      return c.json({ success: false, error: 'Idempotency-Key must be a UUID' }, 400);
    }

    if (!body.title || !body.messageType || !body.messageContent || !body.targetType) {
      return c.json(
        { success: false, error: 'title, messageType, messageContent, and targetType are required' },
        400,
      );
    }

    const contentError = validateMessageContent(body.messageType, body.messageContent);
    if (contentError) return c.json({ success: false, error: contentError }, 400);
    const variableError = unsupportedVariablesError(body.messageContent);
    if (variableError) {
      return c.json({ success: false, error: variableError }, 400);
    }

    if (body.targetType === 'tag' && !body.targetTagId) {
      return c.json(
        { success: false, error: 'targetTagId is required when targetType is "tag"' },
        400,
      );
    }

    if (body.targetType === 'multi-account-dedup') {
      if (!Array.isArray(body.accountIds) || body.accountIds.length < 1) {
        return c.json({ success: false, error: 'accountIds (length >= 1) required for multi-account-dedup' }, 400);
      }
      if (!Array.isArray(body.dedupPriority)) {
        return c.json({ success: false, error: 'dedupPriority (array, may be empty) required for multi-account-dedup' }, 400);
      }
      // Defense in depth: drop priority entries not in accountIds before persisting.
      body.dedupPriority = body.dedupPriority.filter((id: unknown) =>
        typeof id === 'string' && body.accountIds!.includes(id));
    }

    if (idempotencyKey) {
      const existing = await getBroadcastById(c.env.DB, idempotencyKey);
      if (existing) {
        if (!sameCreateRequest(existing, body)) {
          return c.json({ success: false, error: 'Idempotency-Key was already used with a different request' }, 409);
        }
        c.header('Idempotency-Replayed', 'true');
        return c.json({ success: true, data: serializeBroadcast(existing) }, 200);
      }
    }

    // NOTE: do not "helpfully" fill in line_account_id when the caller omits it.
    // A NULL here does leave messages_log.line_account_id NULL (so those sends fall
    // out of per-account views), but pinning an account changes *who receives the
    // broadcast*: the queued tag/segment executors filter recipients with a strict
    // `f.line_account_id = ?`, so friends carrying a legacy NULL account_id would be
    // silently dropped from the audience. Callers that want per-account attribution
    // should pass accountId explicitly.
    let broadcast: DbBroadcast;
    try {
      broadcast = await createBroadcast(c.env.DB, {
        id: idempotencyKey,
        title: body.title,
        messageType: body.messageType,
        messageContent: body.messageContent,
        targetType: body.targetType,
        targetTagId: body.targetTagId ?? null,
        scheduledAt: body.scheduledAt ?? null,
        accountIds: body.accountIds,
        dedupPriority: body.dedupPriority,
        trackLinks: body.trackLinks,
        lineAccountId: body.lineAccountId ?? null,
        altText: body.altText ?? null,
      });
    } catch (createError) {
      // Concurrent retries may both pass the SELECT above. The primary key makes
      // only one INSERT win; the loser is returned as an idempotent replay.
      const existing = idempotencyKey
        ? await getBroadcastById(c.env.DB, idempotencyKey)
        : null;
      if (!existing) throw createError;
      if (!sameCreateRequest(existing, body)) {
        return c.json({ success: false, error: 'Idempotency-Key was already used with a different request' }, 409);
      }
      c.header('Idempotency-Replayed', 'true');
      return c.json({ success: true, data: serializeBroadcast(existing) }, 200);
    }

    return c.json({ success: true, data: serializeBroadcast(broadcast) }, 201);
  } catch (err) {
    console.error('POST /api/broadcasts error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PUT /api/broadcasts/:id - update draft
broadcasts.put('/api/broadcasts/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const existing = await getBroadcastById(c.env.DB, id);

    if (!existing) {
      return c.json({ success: false, error: 'Broadcast not found' }, 404);
    }

    // The edit path below clears success_count / sent_at / line_request_id —
    // for a current-month usage record that would erase spent budget, so it
    // is refused with the same lock as DELETE. Checked before the status
    // gate: the lock must hold even for rows the status check would let
    // through (defense in depth against status-gate races or loosening).
    if (isLockedUsageRecord(c.env, existing)) {
      return c.json({ success: false, error: 'usage_record_locked' }, 403);
    }

    if (existing.status !== 'draft' && existing.status !== 'scheduled') {
      return c.json({ success: false, error: 'Only draft or scheduled broadcasts can be updated' }, 400);
    }

    const body = await c.req.json<{
      title?: string;
      messageType?: BroadcastMessageType;
      messageContent?: string;
      targetType?: BroadcastTargetType;
      targetTagId?: string | null;
      scheduledAt?: string | null;
      trackLinks?: boolean;
      segmentConditions?: unknown;
    }>();

    // Saved segment conditions (include / exclude tags). These used to be
    // silently dropped here, so the admin UI's segment editor had no effect on
    // the actual send. Validate and persist them; every send/preview path reads
    // them back via savedSegmentAudience().
    const effectiveTarget = body.targetType ?? existing.target_type;
    let segmentUpdate: string | null | undefined;
    if (body.segmentConditions !== undefined) {
      let parsed: SegmentCondition | null;
      try {
        parsed = parseSavedSegmentConditions(body.segmentConditions);
      } catch (e) {
        return c.json({ success: false, error: `Invalid segment conditions: ${(e as Error).message}` }, 400);
      }
      if (parsed && effectiveTarget !== 'all' && effectiveTarget !== 'tag') {
        return c.json({ success: false, error: 'Segment conditions are only supported for all / tag targets' }, 400);
      }
      segmentUpdate = parsed ? JSON.stringify(parsed) : null;
    } else if (effectiveTarget !== 'all' && effectiveTarget !== 'tag') {
      // Switching to a target that cannot carry conditions clears them.
      segmentUpdate = null;
    }

    if (body.messageContent !== undefined || body.messageType !== undefined) {
      const contentError = validateMessageContent(body.messageType ?? existing.message_type, body.messageContent ?? existing.message_content);
      if (contentError) return c.json({ success: false, error: contentError }, 400);
    }
    if (body.messageContent !== undefined) {
      const variableError = unsupportedVariablesError(body.messageContent);
      if (variableError) {
        return c.json({ success: false, error: variableError }, 400);
      }
    }

    // Keep status in sync with scheduledAt changes
    let statusUpdate: 'draft' | 'scheduled' | undefined;
    if (body.scheduledAt !== undefined) {
      statusUpdate = body.scheduledAt ? 'scheduled' : 'draft';
    }

    const updated = await updateBroadcast(c.env.DB, id, {
      title: body.title,
      message_type: body.messageType,
      message_content: body.messageContent,
      target_type: body.targetType,
      target_tag_id: body.targetTagId,
      scheduled_at: body.scheduledAt,
      ...(body.trackLinks !== undefined ? { track_links: body.trackLinks ? 1 : 0 } : {}),
      ...(statusUpdate !== undefined ? { status: statusUpdate } : {}),
    });

    // 失敗 partial dedup broadcast を draft に戻して編集 → 再送するケースで、
    // 残っていた resume 用 state を全部クリアして fresh campaign として送り直せる
    // ようにする。
    // - dedup_progress: 残すと過去 partial を skip して mixed delivery 事故
    // - success_count: 残すと recover 経路の `success_count > 0 + dedup_progress=NULL`
    //   排除条件にひっかかって永久に stuck になる (再 lock 後 crash で復旧不可)
    // - failed_account_ids: 過去 attempt の失敗 mark を継承するのは misleading
    // - batch_lock_at: stale lock 跡を残さない
    // - sent_at: 念のため NULL に戻す。getQueuedBroadcasts / recoverStalledBroadcasts は
    //   `sent_at IS NULL` を要求するので、過去 sent 値が残ると永久 stuck の元
    // - aggregation_unit / line_request_id: 過去送信の insight 集計参照を残さない
    await c.env.DB.prepare(
      `UPDATE broadcasts SET
         dedup_progress = NULL,
         batch_lock_at = NULL,
         success_count = 0,
         failed_account_ids = NULL,
         sent_at = NULL,
         aggregation_unit = NULL,
         line_request_id = NULL
       WHERE id = ?`,
    ).bind(id).run();

    if (segmentUpdate !== undefined) {
      await c.env.DB.prepare(`UPDATE broadcasts SET segment_conditions = ? WHERE id = ?`)
        .bind(segmentUpdate, id).run();
    }

    // 過去 send の insight 行を削除する。createBroadcastInsight は idempotent で
    // 既存行があれば skip する設計のため、削除しないと再送時に新しい pending
    // insight が作られず getPendingInsights / GET /insight が古い metrics を返し続ける。
    await c.env.DB.prepare(
      `DELETE FROM broadcast_insights WHERE broadcast_id = ?`,
    ).bind(id).run();

    const fresh = segmentUpdate !== undefined ? await getBroadcastById(c.env.DB, id) : updated;
    return c.json({ success: true, data: fresh ? serializeBroadcast(fresh) : null });
  } catch (err) {
    console.error('PUT /api/broadcasts/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// DELETE /api/broadcasts/:id - delete
broadcasts.delete('/api/broadcasts/:id', async (c) => {
  try {
    const id = c.req.param('id');
    // Current-month usage records are locked until the month rolls over (see
    // isLockedUsageRecord). With no monthly limit configured the fetch is
    // skipped and deletion behaves exactly as before.
    if (quotaConfig(c.env).monthlyMessagesMax > 0) {
      const existing = await getBroadcastById(c.env.DB, id);
      if (isLockedUsageRecord(c.env, existing)) {
        return c.json({ success: false, error: 'usage_record_locked' }, 403);
      }
    }
    await deleteBroadcast(c.env.DB, id);
    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('DELETE /api/broadcasts/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * True when this row is the current JST month's only durable usage record: a
 * sent all-target (broadcast API) send wrote no per-recipient messages_log
 * rows, so its broadcasts row (line_request_id set, sent_at in this month) IS
 * the tally (see services/quota.ts). While a monthly limit is active such
 * rows must be neither deleted nor edited — both would erase spent budget.
 * Shared by the DELETE and PUT guards so the condition cannot drift.
 */
function isLockedUsageRecord(
  env: { QUOTA_MONTHLY_MESSAGES_MAX?: string },
  existing: DbBroadcast | null,
): boolean {
  if (quotaConfig(env).monthlyMessagesMax === 0) return false;
  if (!existing || existing.target_type !== 'all') return false;
  const lineRequestId = (existing as unknown as Record<string, unknown>).line_request_id;
  return (
    lineRequestId != null
    && typeof existing.sent_at === 'string'
    && existing.sent_at >= monthStartJst()
  );
}

// POST /api/broadcasts/:id/send - send now (tag配信で500人超はキュー方式)
//
// Atomic UPDATE-WHERE で多重起動を防ぐ。check-then-act の TOCTOU race だと、
// 並列リクエストが同時に status='draft' を読んで両方が processBroadcastSend に
// 進入しうる (2026-04-10 19:50 の重複配信事故 broadcast 0069eb9f / 57c9667d)。
// 既存の lock 修正 (a27ad9f / bffcdf8 / 3ac2fec) は cron / scheduled 経路を
// 守ったが、API direct 経路は未対応のままだった。
broadcasts.post('/api/broadcasts/:id/send', async (c) => {
  try {
    const id = c.req.param('id');
    const existing = await getBroadcastById(c.env.DB, id);

    if (!existing) {
      return c.json({ success: false, error: 'Broadcast not found' }, 404);
    }

    if (existing.status !== 'draft' && existing.status !== 'scheduled') {
      return c.json({ success: false, error: 'Broadcast is already sent or sending' }, 409);
    }
    const lineClient = await resolveBroadcastSender(
      c.env.DB, existing, new LineClient(c.env.LINE_CHANNEL_ACCESS_TOKEN),
    );

    const variableError = unsupportedVariablesError(existing.message_content);
    if (variableError) {
      return c.json({ success: false, error: variableError }, 400);
    }

    // Opt-in usage quota: while over the limit, bulk sends are refused with a
    // structured 403 the admin UI can explain (1:1 replies are unaffected).
    const quota = await getQuotaUsage(c.env.DB, c.env);
    if (quota.exceeded) {
      return c.json({ success: false, error: 'quota_exceeded', quota }, 403);
    }
    // Saved segment conditions (include / exclude tags) → always the segment
    // queue, delivering only to the matching audience. Checked before every
    // other branch so no path can fall back to the unfiltered target.
    const segmentAudience = savedSegmentAudience(existing);
    if (segmentAudience) {
      const { total, missingName } = await countSegmentAudience(c.env.DB, existing, segmentAudience);
      if (hasRecipientVariables(existing.message_content) && missingName > 0) {
        return c.json({
          success: false,
          error: `Cannot personalize broadcast: ${missingName} recipient(s) have no display name`,
        }, 400);
      }
      if (quota.monthlyMessages.max > 0 && wouldExceedMonthlyQuota(quota, total)) {
        return c.json({ success: false, error: 'quota_exceeded', quota }, 403);
      }
      const lockResult = await c.env.DB.prepare(
        `UPDATE broadcasts
            SET status = 'sending', batch_offset = 0, total_count = ?, segment_conditions = ?
          WHERE id = ? AND status IN ('draft','scheduled')`,
      ).bind(total, JSON.stringify(segmentAudience), id).run();
      if (!lockResult.meta.changes) {
        return c.json({ success: false, error: 'Broadcast is already sent or sending' }, 409);
      }
      try {
        const ctx = c.executionCtx as ExecutionContext;
        const defaultClient = new LineClient(c.env.LINE_CHANNEL_ACCESS_TOKEN);
        ctx.waitUntil(
          processQueuedBroadcasts(c.env.DB, defaultClient, c.env.WORKER_URL, c.env).catch((err) => {
            console.error('[segment-broadcast] background queue processing failed:', err);
          }),
        );
      } catch (kickErr) {
        console.warn('[segment-broadcast] waitUntil unavailable, falling back to cron:', kickErr);
      }
      return c.json({
        success: true,
        data: { id, status: 'sending', totalCount: total },
        queued: true,
        message: 'Segment broadcast queued for background processing',
      }, 202);
    }

    // Also refuse when the projected total would cross the monthly limit, so
    // one big send just under the limit cannot overshoot it wholesale.
    //
    // Personalized delivery additionally validates missing recipient names below.
    const personalizedSend = hasRecipientVariables(existing.message_content)
      && existing.target_type !== 'multi-account-dedup';
    if (!personalizedSend && quota.monthlyMessages.max > 0) {
      const estimate = await estimateSendAudience(c.env.DB, existing);
      if (wouldExceedMonthlyQuota(quota, estimate)) {
        return c.json({ success: false, error: 'quota_exceeded', quota }, 403);
      }
    }

    // LINE's multicast/broadcast endpoints accept one shared Message object;
    // recipient-name variables therefore require per-friend push delivery.
    // Queue these even for a small audience so they run within Worker limits.
    if (personalizedSend) {
      // Audience filter shared with the scheduled pre-claim guard
      // (personalizedAudienceCount in services/quota.ts) — single definition.
      const filter = personalizedAudienceFilter(existing);
      if (!filter) {
        return c.json({ success: false, error: 'targetTagId is required for tag delivery' }, 400);
      }

      const audience = await c.env.DB.prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN f.display_name IS NULL OR trim(f.display_name) = '' THEN 1 ELSE 0 END) AS missing_name
           FROM friends f
          WHERE ${filter.where}`,
      ).bind(...filter.binds).first<{ total: number; missing_name: number | null }>();
      const total = Number(audience?.total ?? 0);
      const missingName = Number(audience?.missing_name ?? 0);
      if (missingName > 0) {
        return c.json({
          success: false,
          error: `Cannot personalize broadcast: ${missingName} recipient(s) have no display name`,
        }, 400);
      }

      // Same projected-audience refusal as the other targets, using this
      // branch's exact audience count — the same WHERE (account filter
      // included) that the queued personalized send will deliver to.
      if (quota.monthlyMessages.max > 0 && wouldExceedMonthlyQuota(quota, total)) {
        return c.json({ success: false, error: 'quota_exceeded', quota }, 403);
      }

      const conditions: SegmentCondition = existing.target_type === 'tag'
        ? { operator: 'AND', rules: [
            { type: 'is_following', value: true },
            { type: 'tag_exists', value: existing.target_tag_id! },
          ] }
        : { operator: 'AND', rules: [{ type: 'is_following', value: true }] };
      const lockResult = await c.env.DB.prepare(
        `UPDATE broadcasts
            SET status = 'sending', batch_offset = 0, total_count = ?, segment_conditions = ?
          WHERE id = ? AND status IN ('draft','scheduled')`,
      ).bind(total, JSON.stringify(conditions), id).run();
      if (!lockResult.meta.changes) {
        return c.json({ success: false, error: 'Broadcast is already sent or sending' }, 409);
      }

      try {
        const ctx = c.executionCtx as ExecutionContext;
        const defaultClient = new LineClient(c.env.LINE_CHANNEL_ACCESS_TOKEN);
        ctx.waitUntil(
          processQueuedBroadcasts(c.env.DB, defaultClient, c.env.WORKER_URL, c.env).catch((err) => {
            console.error('[personalized-broadcast] background queue processing failed:', err);
          }),
        );
      } catch (kickErr) {
        console.warn('[personalized-broadcast] waitUntil unavailable, falling back to cron:', kickErr);
      }

      return c.json({
        success: true,
        data: { id, status: 'sending', totalCount: total },
        queued: true,
        message: 'Personalized broadcast queued for per-recipient delivery',
      }, 202);
    }

    // multi-account-dedup は常にキュー方式 — Worker の30秒制限を超えるため
    if (existing.target_type === 'multi-account-dedup') {
      // Always queue — never run inline. The executor walks per-account multicast
      // loops which can exceed the Worker's 30 s wall-clock if invoked synchronously.
      // Use status='sending' + batch_offset=0 to signal queued; processed by cron
      // via processQueuedBroadcasts (schema CHECK allows only draft/scheduled/sending/sent).
      //
      // total_count を同期計算して書く: progress polling が 0/0 のまま固まらないように。
      // computeDedupBroadcastPreview は単一SQL (ROW_NUMBER OVER) なので軽量。
      const rawExisting = existing as unknown as Record<string, unknown>;
      const accountIds = parseJsonArray(rawExisting.account_ids) ?? [];
      const dedupPriority = parseJsonArray(rawExisting.dedup_priority) ?? [];
      const preview = await computeDedupBroadcastPreview(
        c.env.DB,
        accountIds,
        dedupPriority,
        existing.target_tag_id ?? null,
      );

      // executor (processMultiAccountDedupBroadcast) は inactive/missing
      // アカウントを skip するので、total_count もそれに揃える。preview は
      // inactive 分も含めた全件を返すため、ここでアカウント状態を引き直して
      // active 分だけ集計する。これで confirm/progress UI と実送信数が一致する。
      let projectedTotal = 0;
      let missingDisplayNames = 0;
      const { getLineAccountById } = await import('@line-crm/db');
      for (const a of preview.perAccount) {
        const account = await getLineAccountById(c.env.DB, a.accountId);
        if (account && account.is_active) {
          projectedTotal += a.recipients.length;
          missingDisplayNames += a.recipients.filter((r) => !r.displayName?.trim()).length;
        }
      }
      if (hasRecipientVariables(existing.message_content) && missingDisplayNames > 0) {
        return c.json({
          success: false,
          error: `Cannot personalize broadcast: ${missingDisplayNames} recipient(s) have no display name`,
        }, 400);
      }

      // Same projected-audience refusal as the other targets, before the
      // claim. estimateSendAudience returns null for dedup (no cheap COUNT),
      // so the generic guard above cannot cover this branch — but the branch
      // already computes projectedTotal from the preview, so apply it here.
      if (quota.monthlyMessages.max > 0 && wouldExceedMonthlyQuota(quota, projectedTotal)) {
        return c.json({ success: false, error: 'quota_exceeded', quota }, 403);
      }

      const lockResult = await c.env.DB.prepare(
        `UPDATE broadcasts SET status = 'sending', batch_offset = 0, total_count = ? WHERE id = ? AND status IN ('draft','scheduled')`
      ).bind(projectedTotal, id).run();
      if (!lockResult.meta.changes) {
        return c.json({ success: false, error: 'Broadcast is already sent or sending' }, 409);
      }

      // cron (5min) を待たず即時にバックグラウンド処理を起動する。waitUntil なら
      // レスポンス返却後も Worker が処理を続行できる。失敗しても cron が拾うので
      // 二重で安全。processQueuedBroadcasts 内の楽観ロック (batch_offset=-1) が
      // 並走を防ぐ。
      try {
        const ctx = c.executionCtx as ExecutionContext;
        const defaultClient = new LineClient(c.env.LINE_CHANNEL_ACCESS_TOKEN);
        ctx.waitUntil(
          processQueuedBroadcasts(c.env.DB, defaultClient, c.env.WORKER_URL, c.env).catch((err) => {
            console.error('[multi-account-dedup] background queue processing failed:', err);
          }),
        );
      } catch (kickErr) {
        // ExecutionContext 未利用環境 (test 等) — cron 経由にフォールバック
        console.warn('[multi-account-dedup] waitUntil unavailable, falling back to cron:', kickErr);
      }

      return c.json({
        success: true,
        data: { id, status: 'sending', totalCount: projectedTotal },
        queued: true,
        message: 'Broadcast queued for immediate background processing',
      }, 202);
    }

    // target_type='tag' で対象が多い場合はキュー方式
    if (existing.target_type === 'tag' && existing.target_tag_id) {
      const { getFriendsByTag } = await import('@line-crm/db');
      const friends = await getFriendsByTag(c.env.DB, existing.target_tag_id, existing.line_account_id);
      const followingCount = friends.filter(f => f.is_following).length;

      if (followingCount > 500) {
        // Atomic lock: status='draft'|'scheduled' のときだけ status='sending' に遷移
        const tagMarker = JSON.stringify({ operator: 'AND', rules: [{ type: 'is_following', value: true }, { type: 'tag_exists', value: existing.target_tag_id }] });
        const lockResult = await c.env.DB.prepare(
          `UPDATE broadcasts SET status = 'sending', batch_offset = 0, segment_conditions = ? WHERE id = ? AND status IN ('draft','scheduled')`
        ).bind(tagMarker, id).run();
        if (!lockResult.meta.changes) {
          return c.json({ success: false, error: 'Broadcast is already sent or sending' }, 409);
        }
        const result = await getBroadcastById(c.env.DB, id);
        return c.json({ success: true, data: result ? serializeBroadcast(result) : null, queued: true, message: 'Broadcast queued for batch processing by Cron' }, 202);
      }
    }

    // 500人以下またはtarget_type='all'は即時送信
    // accessToken 解決は lock 前に行う (setup 失敗時に status='sending' で stuck しないため、
    // 即時送信パスには recoverStalledBroadcasts がない)

    // atomic lock — 'draft' と 'scheduled' を分けて単一 UPDATE で claim する。
    // batch_lock_at = NULL: 以前の予約 claim の時刻が残っていると、進行中の即時送信を
    // recoverStalledBroadcasts が「固着した予約配信」と誤認して scheduled に戻し得る (#371)。
    // 各 UPDATE は単一 write statement なので read-then-write transaction の
    // SQLITE_BUSY_SNAPSHOT を引き起こさず、claim 成功時の status も WHERE 句から
    // 一意に確定する (rollback 時の status 復元に使用)。
    let claimedStatus: 'draft' | 'scheduled' | null = null;
    const scheduledClaimMarker = existing.batch_lock_at ?? null;
    const draftClaim = await c.env.DB.prepare(
      `UPDATE broadcasts SET status = 'sending', batch_lock_at = NULL WHERE id = ? AND status = 'draft'`
    ).bind(id).run();
    if (draftClaim.meta.changes) {
      claimedStatus = 'draft';
    } else {
      const schedClaim = await c.env.DB.prepare(
        `UPDATE broadcasts SET status = 'sending', batch_lock_at = NULL WHERE id = ? AND status = 'scheduled' AND batch_lock_at IS ?`
      ).bind(id, scheduledClaimMarker).run();
      if (schedClaim.meta.changes) {
        claimedStatus = 'scheduled';
      }
    }
    if (!claimedStatus) {
      return c.json({ success: false, error: 'Broadcast is already sent or sending' }, 409);
    }

    // processBroadcastSend は内部の try/catch で multicast 失敗を 'draft' に戻すが、
    // 冒頭 (updateBroadcastStatus / getBroadcastById / autoTrackContent / buildMessage) で
    // 失敗した場合は内部 catch の対象外。lock を外側で必ず rollback する。
    try {
      await processBroadcastSend(c.env.DB, lineClient, id, c.env.WORKER_URL);
    } catch (err) {
      if (err instanceof BroadcastDeliveryError) throw err;
      await c.env.DB.prepare(
        `UPDATE broadcasts SET status = ?, batch_lock_at = ? WHERE id = ? AND status = 'sending'`
      ).bind(claimedStatus, claimedStatus === 'scheduled' ? scheduledClaimMarker : null, id).run();
      throw err;
    }

    const result = await getBroadcastById(c.env.DB, id);
    return c.json({ success: true, data: result ? serializeBroadcast(result) : null });
  } catch (err) {
    if (err instanceof BroadcastDeliveryError) return c.json({ success: false, error: err.message }, 502);
    if (err instanceof BroadcastSenderError) return c.json({ success: false, error: err.message }, 400);
    // LINE プランのクォータ不足ガード (services/broadcast.ts) の typed error。
    // オペレーターには 500 ではなく理由を返す (詳細は broadcasts.last_error にも
    // 記録済み)。
    if (err instanceof LinePlanQuotaError) {
      return c.json({ success: false, error: 'line_plan_quota_insufficient' }, 403);
    }
    console.error('POST /api/broadcasts/:id/send error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/broadcasts/:id/send-segment - send to a filtered segment (常にキュー方式)
broadcasts.post('/api/broadcasts/:id/send-segment', async (c) => {
  try {
    const id = c.req.param('id');
    const existing = await getBroadcastById(c.env.DB, id);

    if (!existing) {
      return c.json({ success: false, error: 'Broadcast not found' }, 404);
    }

    const body = await c.req.json<{ conditions: SegmentCondition }>();

    if (!body.conditions || !body.conditions.operator || !Array.isArray(body.conditions.rules)) {
      return c.json(
        { success: false, error: 'conditions with operator and rules array is required' },
        400,
      );
    }

    if (existing.status !== 'draft' && existing.status !== 'scheduled') {
      return c.json({ success: false, error: 'Broadcast is already sent or sending' }, 409);
    }
    await resolveBroadcastSender(
      c.env.DB, existing, new LineClient(c.env.LINE_CHANNEL_ACCESS_TOKEN),
    );

    const variableError = unsupportedVariablesError(existing.message_content);
    if (variableError) {
      return c.json({ success: false, error: variableError }, 400);
    }

    // Same opt-in usage quota gate as /send (bulk sends only), including the
    // projected-total check — the segment COUNT is a single cheap query.
    const quota = await getQuotaUsage(c.env.DB, c.env);
    if (quota.exceeded) {
      return c.json({ success: false, error: 'quota_exceeded', quota }, 403);
    }
    if (quota.monthlyMessages.max > 0) {
      const { buildSegmentQuery } = await import('../services/segment-query.js');
      const { sql, bindings } = buildSegmentQuery(body.conditions);
      const segAccountId = (existing as unknown as Record<string, unknown>).line_account_id as string | null;
      let countSql = `SELECT COUNT(*) as count FROM (${sql}) q`;
      const countBindings = [...bindings];
      if (segAccountId) {
        countSql = `SELECT COUNT(*) as count FROM (${sql.replace('WHERE', 'WHERE f.line_account_id = ? AND')}) q`;
        countBindings.unshift(segAccountId);
      }
      const segCount = await c.env.DB.prepare(countSql).bind(...countBindings).first<{ count: number }>();
      if (wouldExceedMonthlyQuota(quota, segCount?.count ?? 0)) {
        return c.json({ success: false, error: 'quota_exceeded', quota }, 403);
      }
    }

    if (hasRecipientVariables(existing.message_content)) {
      const { buildSegmentQuery } = await import('../services/segment-query.js');
      const { sql, bindings } = buildSegmentQuery(body.conditions);
      const accountId = (existing as unknown as Record<string, unknown>).line_account_id as string | null;
      let audienceSql = `SELECT COUNT(*) AS total,
                                SUM(CASE WHEN q.display_name IS NULL OR trim(q.display_name) = '' THEN 1 ELSE 0 END) AS missing_name
                           FROM (${sql}) q`;
      const audienceBindings = [...bindings];
      if (accountId) {
        audienceSql = `SELECT COUNT(*) AS total,
                              SUM(CASE WHEN q.display_name IS NULL OR trim(q.display_name) = '' THEN 1 ELSE 0 END) AS missing_name
                         FROM (${sql.replace('WHERE', 'WHERE f.line_account_id = ? AND')}) q`;
        audienceBindings.unshift(accountId);
      }
      const audience = await c.env.DB.prepare(audienceSql)
        .bind(...audienceBindings)
        .first<{ total: number; missing_name: number | null }>();
      if (Number(audience?.missing_name ?? 0) > 0) {
        return c.json({
          success: false,
          error: `Cannot personalize broadcast: ${audience!.missing_name} recipient(s) have no display name`,
        }, 400);
      }
    }

    // Atomic lock: status='draft'|'scheduled' のときだけ status='sending' に遷移
    const lockResult = await c.env.DB.prepare(
      `UPDATE broadcasts SET status = 'sending', batch_offset = 0, segment_conditions = ? WHERE id = ? AND status IN ('draft','scheduled')`
    ).bind(JSON.stringify(body.conditions), id).run();
    if (!lockResult.meta.changes) {
      return c.json({ success: false, error: 'Broadcast is already sent or sending' }, 409);
    }

    const result = await getBroadcastById(c.env.DB, id);
    return c.json({ success: true, data: result ? serializeBroadcast(result) : null, queued: true, message: 'Broadcast queued for batch processing by Cron' }, 202);
  } catch (err) {
    if (err instanceof BroadcastDeliveryError) return c.json({ success: false, error: err.message }, 502);
    if (err instanceof BroadcastSenderError) return c.json({ success: false, error: err.message }, 400);
    console.error('POST /api/broadcasts/:id/send-segment error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/broadcasts/:id/insight — インサイト（開封率・クリック率）取得
broadcasts.get('/api/broadcasts/:id/insight', async (c) => {
  try {
    const id = c.req.param('id');
    const insight = await c.env.DB.prepare(
      'SELECT * FROM broadcast_insights WHERE broadcast_id = ? ORDER BY created_at DESC LIMIT 1'
    ).bind(id).first<Record<string, unknown>>();

    if (!insight) {
      return c.json({ success: true, data: null, message: 'Insight not yet available' });
    }

    return c.json({
      success: true,
      data: {
        broadcastId: insight.broadcast_id,
        delivered: insight.delivered,
        uniqueImpression: insight.unique_impression,
        uniqueClick: insight.unique_click,
        uniqueMediaPlayed: insight.unique_media_played,
        openRate: insight.open_rate,
        clickRate: insight.click_rate,
        status: insight.status,
        fetchedAt: insight.fetched_at,
      },
    });
  } catch (err) {
    console.error('GET /api/broadcasts/:id/insight error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/broadcasts/:id/fetch-insight — LINE APIからインサイトを即時取得
broadcasts.post('/api/broadcasts/:id/fetch-insight', async (c) => {
  try {
    const id = c.req.param('id');
    const broadcast = await getBroadcastById(c.env.DB, id);
    if (!broadcast) {
      return c.json({ success: false, error: 'Broadcast not found' }, 404);
    }
    if (broadcast.status !== 'sent') {
      return c.json({ success: false, error: 'Broadcast has not been sent yet' }, 400);
    }

    // DBから直接取得してline_request_id/aggregation_unit/account_ids/failed_account_idsを確実に読む
    const rawBroadcast = await c.env.DB.prepare(
      'SELECT line_request_id, aggregation_unit, line_account_id, target_type, account_ids, failed_account_ids FROM broadcasts WHERE id = ?',
    ).bind(id).first<Record<string, string | null>>();
    const lineRequestId = rawBroadcast?.line_request_id || null;
    const aggregationUnit = rawBroadcast?.aggregation_unit || null;
    const targetType = rawBroadcast?.target_type || null;

    if (!lineRequestId && !aggregationUnit) {
      return c.json({ success: false, error: 'No line_request_id or aggregation_unit available for this broadcast' }, 400);
    }

    let delivered: number | null = null;
    let uniqueImpression: number | null = null;
    let uniqueClick: number | null = null;
    let uniqueMediaPlayed: number | null = null;
    let rawResponse: string = '{}';

    const sentDate = broadcast.sent_at!.slice(0, 10).replace(/-/g, '');

    if (lineRequestId) {
      // broadcast API ('all') 経由の insight: 単一 lineRequestId で取れる
      const accountId = rawBroadcast?.line_account_id || null;
      let accessToken = c.env.LINE_CHANNEL_ACCESS_TOKEN;
      if (accountId) {
        const { getLineAccountById } = await import('@line-crm/db');
        const account = await getLineAccountById(c.env.DB, accountId);
        if (!account) throw new Error('Insight LINE account not found');
        accessToken = account.channel_access_token;
      }
      const lineClient = new LineClient(accessToken);
      const response = await lineClient.getMessageEventInsight(lineRequestId) as Record<string, unknown>;
      const overview = response.overview as Record<string, unknown> | undefined;
      delivered = (overview?.delivered as number) ?? null;
      uniqueImpression = (overview?.uniqueImpression as number) ?? null;
      uniqueClick = (overview?.uniqueClick as number) ?? null;
      uniqueMediaPlayed = (overview?.uniqueMediaPlayed as number) ?? null;
      rawResponse = JSON.stringify(response);
    } else if (aggregationUnit && targetType === 'multi-account-dedup') {
      // 多アカ dedup: 同じ unit 名を全アカウントの multicast で共有しているが、
      // LINE 側のカウントはチャネルごとに独立しているため、各アカウントの
      // channel_access_token で getUnitInsight を呼んで合算する。
      // failed_account_ids は除外しない: アカウントは途中バッチで例外を出しても
      // それ以前のバッチは送信成功している可能性があるため、部分配信の insight も
      // 拾うべき。
      const accountIds = parseJsonArray(rawBroadcast?.account_ids) ?? [];

      const { getLineAccountById } = await import('@line-crm/db');
      const responses: Array<{ accountId: string; data: Record<string, unknown> }> = [];

      let aggImpression = 0;
      let aggClick = 0;
      let aggMedia = 0;
      let hasAnyData = false;
      let allCallsFailed = true;

      for (const aid of accountIds) {
        // is_active は意図的にチェックしない: 送信時にアクティブだったアカウントが
        // insight 取得時に deactivate されてる可能性がある。token があれば LINE
        // API は叩けるので、過去配信の集計を欠損させない。
        const account = await getLineAccountById(c.env.DB, aid);
        if (!account) continue;
        const client = new LineClient(account.channel_access_token);
        try {
          const response = await client.getUnitInsight(aggregationUnit, sentDate, sentDate) as Record<string, unknown>;
          responses.push({ accountId: aid, data: response });
          allCallsFailed = false;
          const messages = response.messages as Array<Record<string, unknown>> | undefined;
          const overview = messages?.[0] || {};
          aggImpression += (overview.uniqueImpression as number) ?? 0;
          aggClick += (overview.uniqueClick as number) ?? 0;
          aggMedia += (overview.uniqueMediaPlayed as number) ?? 0;
          if (messages && messages.length > 0) hasAnyData = true;
        } catch (err) {
          console.error(`[fetch-insight] dedup account ${aid} failed:`, err);
          responses.push({ accountId: aid, data: { error: String(err) } });
        }
      }

      if (allCallsFailed && accountIds.length > 0) {
        // 全アカウントの API 呼び出しが失敗した場合、blank insight を保存して
        // retry ボタンを潰さないように 502 を返す (ユーザーが再試行できる状態)。
        return c.json({
          success: false,
          error: 'All account insight fetches failed; please retry later',
        }, 502);
      }

      if (hasAnyData) {
        uniqueImpression = aggImpression;
        uniqueClick = aggClick;
        uniqueMediaPlayed = aggMedia;
      }
      // delivered は unit insight には含まれない (LINE 仕様)。dedup の場合は
      // broadcasts.success_count を delivered として採用する (送達数の近似値)。
      delivered = (broadcast as unknown as Record<string, number | null>).success_count ?? null;
      rawResponse = JSON.stringify({ perAccount: responses });
    } else if (aggregationUnit) {
      // tag broadcast (単一アカ): 既存パス
      const accountId = rawBroadcast?.line_account_id || null;
      let accessToken = c.env.LINE_CHANNEL_ACCESS_TOKEN;
      if (accountId) {
        const { getLineAccountById } = await import('@line-crm/db');
        const account = await getLineAccountById(c.env.DB, accountId);
        if (!account) throw new Error('Insight LINE account not found');
        accessToken = account.channel_access_token;
      }
      const lineClient = new LineClient(accessToken);
      const response = await lineClient.getUnitInsight(aggregationUnit, sentDate, sentDate) as Record<string, unknown>;
      const messages = response.messages as Array<Record<string, unknown>> | undefined;
      const overview = messages?.[0] || {};
      uniqueImpression = (overview.uniqueImpression as number) ?? null;
      uniqueClick = (overview.uniqueClick as number) ?? null;
      uniqueMediaPlayed = (overview.uniqueMediaPlayed as number) ?? null;
      rawResponse = JSON.stringify(response);
    }

    const openRate = (delivered && uniqueImpression) ? uniqueImpression / delivered : null;
    const clickRate = (delivered && uniqueClick) ? uniqueClick / delivered : null;

    // 旧コードの `ON CONFLICT(broadcast_id)` は broadcast_insights.broadcast_id に
    // UNIQUE 制約がないため D1 が `SQLITE_ERROR: ON CONFLICT clause does not match
    // any PRIMARY KEY or UNIQUE constraint` を返して 500 化していた。
    // SELECT で既存の pending 行を探して UPDATE、なければ INSERT する明示的 upsert に置き換え。
    const { jstNow } = await import('@line-crm/db');
    const now = jstNow();
    const existing = await c.env.DB.prepare(
      'SELECT id FROM broadcast_insights WHERE broadcast_id = ? ORDER BY created_at DESC LIMIT 1',
    ).bind(id).first<{ id: string }>();

    if (existing) {
      await c.env.DB.prepare(
        `UPDATE broadcast_insights SET
           delivered = ?, unique_impression = ?, unique_click = ?, unique_media_played = ?,
           open_rate = ?, click_rate = ?, raw_response = ?, status = 'ready', fetched_at = ?
         WHERE id = ?`,
      ).bind(delivered, uniqueImpression, uniqueClick, uniqueMediaPlayed, openRate, clickRate, rawResponse, now, existing.id).run();
    } else {
      const insightId = crypto.randomUUID();
      await c.env.DB.prepare(
        `INSERT INTO broadcast_insights (id, broadcast_id, delivered, unique_impression, unique_click, unique_media_played, open_rate, click_rate, raw_response, status, fetched_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
      ).bind(insightId, id, delivered, uniqueImpression, uniqueClick, uniqueMediaPlayed, openRate, clickRate, rawResponse, now, now).run();
    }

    return c.json({
      success: true,
      data: { delivered, uniqueImpression, uniqueClick, uniqueMediaPlayed, openRate, clickRate },
    });
  } catch (err) {
    console.error('POST /api/broadcasts/:id/fetch-insight error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/broadcasts/:id/test-send — send to test recipients with 【テスト配信】 label
broadcasts.post('/api/broadcasts/:id/test-send', async (c) => {
  const id = c.req.param('id');
  try {
    const broadcast = await getBroadcastById(c.env.DB, id);
    if (!broadcast) return c.json({ success: false, error: 'Broadcast not found' }, 404);
    if (broadcast.status !== 'draft') {
      return c.json({ success: false, error: 'Only draft broadcasts can be test-sent' }, 400);
    }

    const raw = broadcast as unknown as Record<string, unknown>;
    const accountId = raw.line_account_id as string | null;
    if (!accountId) return c.json({ success: false, error: 'Broadcast has no line_account_id' }, 400);

    // Get test recipients
    const setting = await c.env.DB.prepare(
      `SELECT value FROM account_settings WHERE line_account_id = ? AND key = 'test_recipients'`
    ).bind(accountId).first<{ value: string }>();
    if (!setting) return c.json({ success: false, error: 'No test recipients configured' }, 400);

    const friendIds: string[] = JSON.parse(setting.value);
    if (friendIds.length === 0) return c.json({ success: false, error: 'No test recipients configured' }, 400);

    const placeholders = friendIds.map(() => '?').join(',');
    const friends = await c.env.DB.prepare(
      `SELECT id, line_user_id, display_name FROM friends WHERE id IN (${placeholders})`
    ).bind(...friendIds).all<{ id: string; line_user_id: string; display_name: string | null }>();

    const account = await getLineAccountById(c.env.DB, accountId);
    if (!account) return c.json({ success: false, error: 'LINE account not found' }, 400);
    const lineClient = new LineClient(account.channel_access_token);

    // Build message with test label
    let messageContent = broadcast.message_content;
    const group = parseMessageGroup(messageContent);
    if (group) {
      messageContent = packMessageItems(group.map(item => item.messageType === 'text' ? { ...item, messageContent: `【テスト配信】\n${item.messageContent}` } : item)).messageContent;
    } else if (broadcast.message_type === 'text') {
      messageContent = `【テスト配信】\n${messageContent}`;
    }

    // Auto-track URLs (track_links=0 なら本番送信と同様に短縮せず raw のまま)
    let tracked = { messageType: broadcast.message_type as string, content: messageContent };
    if (broadcast.track_links !== 0) {
      const { autoTrackContent } = await import('../services/auto-track.js');
      // Self-hosted installs may omit WORKER_URL. Use the request URL, never
      // the caller-controlled Origin header, for the Worker's tracking base.
      const trackWorkerUrl = c.env.WORKER_URL || new URL(c.req.url).origin;
      tracked = await autoTrackContent(c.env.DB, broadcast.message_type, messageContent, trackWorkerUrl, {
        lineAccountId: accountId,
      });
    }

    const { extractFlexAltText } = await import('../utils/flex-alt-text.js');
    const liffId = (account as unknown as { liff_id?: string | null }).liff_id ?? null;

    let sent = 0;
    let failed = 0;
    const now = new Date(Date.now() + 9 * 60 * 60_000).toISOString().replace('Z', '+09:00');

    for (const friend of friends.results) {
      try {
        const renderedContent = renderBroadcastMessageContent(tracked.messageType, tracked.content, {
          liffId,
          displayName: friend.display_name,
        });
        assertNoUnresolvedBroadcastVariables(renderedContent);
        const altText = raw.alt_text as string
          || (tracked.messageType === 'flex' ? extractFlexAltText(renderedContent) : undefined);
        const messages = buildMessages(tracked.messageType, renderedContent, buildMessage, altText);
        await lineClient.pushMessage(friend.line_user_id, messages);
        sent++;
        await c.env.DB.prepare(
          `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, delivery_type, source, created_at)
           VALUES (?, ?, 'outgoing', ?, ?, NULL, 'test', 'broadcast', ?)`
        ).bind(crypto.randomUUID(), friend.id, tracked.messageType, renderedContent, now).run();
      } catch (err) {
        console.error(`Test send to ${friend.id} failed:`, err);
        failed++;
      }
    }

    return c.json({ success: true, sent, failed });
  } catch (err) {
    console.error('POST /api/broadcasts/:id/test-send error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/broadcasts/:id/progress — batch send progress
broadcasts.get('/api/broadcasts/:id/progress', async (c) => {
  const id = c.req.param('id');
  const broadcast = await getBroadcastById(c.env.DB, id);
  if (!broadcast) return c.json({ success: false, error: 'Not found' }, 404);

  const raw = broadcast as unknown as Record<string, unknown>;
  return c.json({
    success: true,
    data: {
      status: broadcast.status,
      totalCount: broadcast.total_count,
      successCount: broadcast.success_count,
      batchOffset: raw.batch_offset as number,
    },
  });
});

// POST /api/segments/count — count friends matching segment conditions
broadcasts.post('/api/segments/count', async (c) => {
  const body = await c.req.json<{ conditions: unknown; accountId?: string }>();
  try {
    const { buildSegmentQuery } = await import('../services/segment-query.js');
    const { sql, bindings } = buildSegmentQuery(body.conditions as SegmentCondition);

    let accountSql = sql;
    const accountBindings = [...bindings];
    if (body.accountId) {
      accountSql = sql.replace('WHERE', 'WHERE f.line_account_id = ? AND');
      accountBindings.unshift(body.accountId);
    }

    const countSql = `SELECT COUNT(*) as count FROM (${accountSql}) audience`;
    const result = await c.env.DB.prepare(countSql).bind(...accountBindings).first<{ count: number }>();

    return c.json({ success: true, count: result?.count ?? 0 });
  } catch (err) {
    console.error('POST /api/segments/count error:', err);
    return c.json({ success: false, error: 'Invalid segment conditions' }, 400);
  }
});

export { broadcasts };
