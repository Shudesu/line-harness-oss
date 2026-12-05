import { jstNow } from './utils.js';
export type BroadcastTargetType = 'all' | 'tag' | 'segment' | 'multi-account-dedup';
export type BroadcastStatus = 'draft' | 'scheduled' | 'sending' | 'sent';
export type BroadcastMessageType = 'text' | 'image' | 'flex';

export interface Broadcast {
  id: string;
  title: string;
  message_type: BroadcastMessageType;
  message_content: string;
  target_type: BroadcastTargetType;
  target_tag_id: string | null;
  status: BroadcastStatus;
  scheduled_at: string | null;
  sent_at: string | null;
  total_count: number;
  success_count: number;
  created_at: string;
  account_ids: string | null;
  dedup_priority: string | null;
  failed_account_ids: string | null;
  dedup_progress: string | null;
  batch_lock_at: string | null;
  segment_conditions?: string | null;
  batch_offset?: number;
  track_links: number;
  line_account_id?: string | null;
  alt_text?: string | null;
  /** 直近の送信失敗理由 (クォータ不足ガード等)。送信成功で NULL に戻る。 */
  last_error?: string | null;
}

export async function getBroadcasts(db: D1Database, accountId?: string): Promise<Broadcast[]> {
  let sql = `SELECT b.*,
       bi.status as insight_status,
       bi.open_rate, bi.click_rate
FROM broadcasts b
LEFT JOIN broadcast_insights bi ON b.id = bi.broadcast_id
  AND bi.id = (SELECT id FROM broadcast_insights WHERE broadcast_id = b.id ORDER BY created_at DESC LIMIT 1)`;
  const params: unknown[] = [];
  if (accountId) {
    // Include:
    //   1. per-account broadcasts whose line_account_id matches (existing behavior)
    //   2. multi-account-dedup broadcasts whose account_ids JSON array contains
    //      the selected account (account_ids is null for legacy/non-dedup paths
    //      so the EXISTS short-circuits safely).
    sql += ` WHERE (
      b.line_account_id = ?
      OR (
        b.target_type = 'multi-account-dedup'
        AND b.account_ids IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(b.account_ids) WHERE value = ?)
      )
    )`;
    params.push(accountId, accountId);
  }
  sql += ` ORDER BY COALESCE(b.sent_at, b.scheduled_at, b.created_at) DESC`;
  const result = params.length > 0
    ? await db.prepare(sql).bind(...params).all<Broadcast>()
    : await db.prepare(sql).all<Broadcast>();
  return result.results;
}

export async function getBroadcastById(
  db: D1Database,
  id: string,
): Promise<Broadcast | null> {
  return db
    .prepare(
      `SELECT b.*,
       bi.id as insight_id, bi.delivered, bi.unique_impression,
       bi.unique_click, bi.unique_media_played,
       bi.open_rate, bi.click_rate, bi.status as insight_status,
       bi.retry_count, bi.fetched_at as insight_fetched_at,
       bi.created_at as insight_created_at
FROM broadcasts b
LEFT JOIN broadcast_insights bi ON b.id = bi.broadcast_id
WHERE b.id = ?`,
    )
    .bind(id)
    .first<Broadcast>();
}

export interface CreateBroadcastInput {
  id?: string;
  title: string;
  messageType: BroadcastMessageType;
  messageContent: string;
  targetType: BroadcastTargetType;
  targetTagId?: string | null;
  scheduledAt?: string | null;
  accountIds?: string[];
  dedupPriority?: string[];
  trackLinks?: boolean;
  lineAccountId?: string | null;
  altText?: string | null;
}

export async function createBroadcast(
  db: D1Database,
  input: CreateBroadcastInput,
): Promise<Broadcast> {
  const id = input.id ?? crypto.randomUUID();
  const now = jstNow();

  const initialStatus: BroadcastStatus = input.scheduledAt ? 'scheduled' : 'draft';

  await db
    .prepare(
      `INSERT INTO broadcasts
         (id, title, message_type, message_content, target_type, target_tag_id, status, scheduled_at, sent_at, total_count, success_count, account_ids, dedup_priority, track_links, line_account_id, alt_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.title,
      input.messageType,
      input.messageContent,
      input.targetType,
      input.targetTagId ?? null,
      initialStatus,
      input.scheduledAt ?? null,
      input.accountIds ? JSON.stringify(input.accountIds) : null,
      input.dedupPriority ? JSON.stringify(input.dedupPriority) : null,
      input.trackLinks === false ? 0 : 1,
      input.lineAccountId ?? null,
      input.altText ?? null,
      now,
    )
    .run();

  return (await getBroadcastById(db, id))!;
}

export type UpdateBroadcastInput = Partial<
  Pick<
    Broadcast,
    | 'title'
    | 'message_type'
    | 'message_content'
    | 'target_type'
    | 'target_tag_id'
    | 'status'
    | 'scheduled_at'
    | 'track_links'
  >
> & { segment_conditions?: string | null };

export async function updateBroadcast(
  db: D1Database,
  id: string,
  updates: UpdateBroadcastInput,
  options: { editableOnly?: boolean } = {},
): Promise<Broadcast | null> {
  const fields: string[] = [];
  const values: unknown[] = [];

  // True while an operator edit leaves a requeued reservation at the same
  // instant (the claim stored it as UTC ISO). Binds that instant once.
  const sameRetry = "status = 'scheduled' AND batch_lock_at IS NOT NULL AND julianday(scheduled_at) = julianday(?)";
  const requestedMs = Date.parse(updates.scheduled_at ?? '');
  const requestedInstant = Number.isFinite(requestedMs) ? new Date(requestedMs).toISOString() : null;

  if (updates.title !== undefined) {
    fields.push('title = ?');
    values.push(updates.title);
  }
  if (updates.message_type !== undefined) {
    fields.push('message_type = ?');
    values.push(updates.message_type);
  }
  if (updates.message_content !== undefined) {
    fields.push('message_content = ?');
    values.push(updates.message_content);
  }
  if (updates.target_type !== undefined) {
    fields.push('target_type = ?');
    values.push(updates.target_type);
  }
  if (updates.target_tag_id !== undefined) {
    fields.push('target_tag_id = ?');
    values.push(updates.target_tag_id);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }
  if (updates.scheduled_at !== undefined) {
    if (options.editableOnly) {
      // Keep the stored spelling of an unchanged retry: SQLite cannot parse
      // every spelling JS accepts (e.g. +0900) on the next comparison.
      fields.push(`scheduled_at = CASE WHEN ${sameRetry} THEN scheduled_at ELSE ? END`);
      values.push(requestedInstant, updates.scheduled_at);
    } else {
      fields.push('scheduled_at = ?');
      values.push(updates.scheduled_at);
    }
  }
  if (updates.track_links !== undefined) {
    fields.push('track_links = ?');
    values.push(updates.track_links ? 1 : 0);
  }

  if (updates.segment_conditions !== undefined) {
    fields.push('segment_conditions = ?');
    values.push(updates.segment_conditions);
  }
  // editableOnly: an operator edit also clears the previous attempt's delivery
  // state. It must be one statement that only matches a still editable row: the
  // cron may claim a reservation at any time, and clearing batch_lock_at of that
  // claim would hide it from the stall recovery (#371).
  if (options.editableOnly) {
    fields.push(
      'dedup_progress = NULL',
      'success_count = 0',
      'failed_account_ids = NULL',
      'sent_at = NULL',
      'aggregation_unit = NULL',
      'line_request_id = NULL',
    );
    // A reservation requeued by the stall recovery keeps its retry marker (and
    // so the 2 hour deadline) unless the operator reschedules it or returns it
    // to draft. SET expressions see the row as it was before this UPDATE.
    if (updates.scheduled_at === null || updates.status === 'draft') {
      fields.push('batch_lock_at = NULL');
    } else if (updates.scheduled_at === undefined) {
      fields.push("batch_lock_at = CASE WHEN status = 'scheduled' THEN batch_lock_at END");
    } else {
      fields.push(`batch_lock_at = CASE WHEN ${sameRetry} THEN batch_lock_at END`);
      values.push(requestedInstant);
    }
  }

  if (fields.length > 0) {
    values.push(id);
    const guard = options.editableOnly ? " AND status IN ('draft', 'scheduled')" : '';
    const result = await db
      .prepare(`UPDATE broadcasts SET ${fields.join(', ')} WHERE id = ?${guard}`)
      .bind(...values)
      .run();
    if (options.editableOnly && !result.meta.changes) return null;
  }

  return getBroadcastById(db, id);
}

export async function deleteBroadcast(db: D1Database, id: string): Promise<void> {
  await db.prepare(`DELETE FROM broadcasts WHERE id = ?`).bind(id).run();
}

export async function createBroadcastInsight(
  db: D1Database,
  broadcastId: string,
): Promise<void> {
  // Idempotent: dedup broadcast の resume 時など、この関数が同じ broadcastId に
  // 対して複数回呼ばれうる。broadcast_insights.broadcast_id に UNIQUE 制約がない
  // ため `INSERT` 単体だと重複行が生まれ、getBroadcastById の LEFT JOIN や
  // /insight ルートが古い pending 行を拾って表示が壊れる。
  // 既存行があれば skip する SELECT-then-INSERT パターンに変更。
  const existing = await db
    .prepare(`SELECT id FROM broadcast_insights WHERE broadcast_id = ? LIMIT 1`)
    .bind(broadcastId)
    .first<{ id: string }>();
  if (existing) return;

  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO broadcast_insights (id, broadcast_id, status) VALUES (?, ?, 'pending')`,
    )
    .bind(id, broadcastId)
    .run();
}

export async function updateBroadcastLineRequestId(
  db: D1Database,
  broadcastId: string,
  lineRequestId: string | null,
  aggregationUnit: string | null,
): Promise<void> {
  await db
    .prepare(
      `UPDATE broadcasts SET line_request_id = ?, aggregation_unit = ? WHERE id = ?`,
    )
    .bind(lineRequestId, aggregationUnit, broadcastId)
    .run();
}

export async function getPendingInsights(
  db: D1Database,
): Promise<
  Array<{
    insightId: string;
    broadcastId: string;
    lineRequestId: string | null;
    aggregationUnit: string | null;
    sentAt: string;
    retryCount: number;
    lineAccountId: string | null;
    targetType: string | null;
    accountIds: string[] | null;
    failedAccountIds: string[] | null;
    successCount: number | null;
  }>
> {
  const result = await db
    .prepare(
      `SELECT bi.id as insight_id, bi.broadcast_id, bi.retry_count,
              b.line_request_id, b.aggregation_unit, b.sent_at, b.line_account_id,
              b.target_type, b.account_ids, b.failed_account_ids, b.success_count
       FROM broadcast_insights bi
       JOIN broadcasts b ON bi.broadcast_id = b.id
       WHERE bi.status = 'pending'
         AND b.sent_at IS NOT NULL
         AND julianday('now', '+9 hours') - julianday(b.sent_at) >= 3`,
    )
    .all();
  const parseArr = (v: unknown): string[] | null => {
    if (!v) return null;
    if (Array.isArray(v)) return v as string[];
    if (typeof v !== 'string') return null;
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? (p as string[]) : null;
    } catch {
      return null;
    }
  };
  return (result.results || []).map((r: Record<string, unknown>) => ({
    insightId: r.insight_id as string,
    broadcastId: r.broadcast_id as string,
    lineRequestId: r.line_request_id as string | null,
    aggregationUnit: r.aggregation_unit as string | null,
    sentAt: r.sent_at as string,
    retryCount: r.retry_count as number,
    lineAccountId: r.line_account_id as string | null,
    targetType: (r.target_type as string | null) ?? null,
    accountIds: parseArr(r.account_ids),
    failedAccountIds: parseArr(r.failed_account_ids),
    successCount: (r.success_count as number | null) ?? null,
  }));
}

export async function updateInsightResult(
  db: D1Database,
  insightId: string,
  result: {
    delivered: number | null;
    uniqueImpression: number | null;
    uniqueClick: number | null;
    uniqueMediaPlayed: number | null;
    rawResponse: string;
  },
): Promise<void> {
  const openRate =
    result.delivered && result.uniqueImpression
      ? result.uniqueImpression / result.delivered
      : null;
  const clickRate =
    result.delivered && result.uniqueClick
      ? result.uniqueClick / result.delivered
      : null;
  const now = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString();
  await db
    .prepare(
      `UPDATE broadcast_insights
       SET delivered = ?, unique_impression = ?, unique_click = ?,
           unique_media_played = ?, open_rate = ?, click_rate = ?,
           raw_response = ?, status = 'ready', fetched_at = ?
       WHERE id = ?`,
    )
    .bind(
      result.delivered,
      result.uniqueImpression,
      result.uniqueClick,
      result.uniqueMediaPlayed,
      openRate,
      clickRate,
      result.rawResponse,
      now,
      insightId,
    )
    .run();
}

export async function markInsightFailed(
  db: D1Database,
  insightId: string,
  retryCount: number,
): Promise<void> {
  const newStatus = retryCount >= 2 ? 'failed' : 'pending';
  await db
    .prepare(
      `UPDATE broadcast_insights SET retry_count = ?, status = ? WHERE id = ?`,
    )
    .bind(retryCount + 1, newStatus, insightId)
    .run();
}

export async function getQueuedBroadcasts(db: D1Database): Promise<Broadcast[]> {
  // Pick up broadcasts explicitly queued for batch processing:
  //   - segment_conditions IS NOT NULL: tag/segment queued batches
  //   - account_ids IS NOT NULL: multi-account-dedup queued batches
  // batch_offset >= 0: ロック中（-1）のものは除外
  // sent_at IS NULL: 完了済みは除外
  const result = await db
    .prepare(
      `SELECT * FROM broadcasts WHERE status = 'sending' AND batch_offset >= 0 AND sent_at IS NULL AND (segment_conditions IS NOT NULL OR account_ids IS NOT NULL) ORDER BY created_at ASC`,
    )
    .all<Broadcast>();
  return result.results;
}

// 中断した予約配信 (tag / all) を自動再送する期限: scheduled_at から 2 時間。
export const INLINE_REQUEUE_WINDOW_MS = 2 * 60 * 60 * 1000;
const INLINE_REQUEUE_WINDOW_DAYS = INLINE_REQUEUE_WINDOW_MS / 86_400_000;
const INLINE_REQUEUE_EXPIRED_ERROR =
  '送信処理が途中で中断され、予約時刻から2時間以上経過したため下書きに戻しました。内容を確認して送信してください。';
const INLINE_REQUEUE_EXPIRY_BATCH = 100;

/** Return overdue retries selected by the scheduler to draft, in one bounded write. */
export async function expireRequeuedBroadcasts(
  db: D1Database,
  overdue: Broadcast[],
): Promise<void> {
  const candidates = overdue.slice(0, INLINE_REQUEUE_EXPIRY_BATCH).map((broadcast) => ({
    id: broadcast.id,
    scheduledAt: broadcast.scheduled_at,
    marker: broadcast.batch_lock_at,
  }));
  if (candidates.length === 0) return;
  await db
    .prepare(
      `UPDATE broadcasts SET status = 'draft', batch_lock_at = NULL, last_error = ?
       WHERE id IN (
         SELECT b.id FROM json_each(?) AS candidate
         CROSS JOIN broadcasts AS b ON b.id = json_extract(candidate.value, '$.id')
         WHERE b.status = 'scheduled'
         AND b.scheduled_at = json_extract(candidate.value, '$.scheduledAt')
         AND b.batch_lock_at = json_extract(candidate.value, '$.marker')
       )`,
    )
    .bind(INLINE_REQUEUE_EXPIRED_ERROR, JSON.stringify(candidates))
    .run();
}

/** Claim the inspected reservation and store its time in SQLite-compatible ISO format. */
export async function claimScheduledBroadcast(
  db: D1Database,
  broadcast: Broadcast,
  claimAt: string,
): Promise<boolean> {
  const priorClaim = broadcast.batch_lock_at ?? null;
  const scheduledTime = new Date(broadcast.scheduled_at ?? '');
  if (!Number.isFinite(scheduledTime.getTime())) return false;
  const normalizedSchedule = scheduledTime.toISOString();
  const result = await db
    .prepare(
      `UPDATE broadcasts SET status = 'sending', batch_lock_at = ?, scheduled_at = ?
       WHERE id = ? AND status = 'scheduled' AND batch_lock_at IS ? AND scheduled_at = ?
       AND (? IS NULL OR julianday('now') - julianday(?) < ${INLINE_REQUEUE_WINDOW_DAYS})`,
    )
    .bind(claimAt, normalizedSchedule, broadcast.id, priorClaim, broadcast.scheduled_at, priorClaim, normalizedSchedule)
    .run();
  return Boolean(result.meta.changes);
}

/**
 * ロック解除: batch_offset=-1 のまま停滞したブロードキャストを復旧する。
 *
 * 2 系統 (idempotency 保護の有無で revoke 閾値を変える):
 * 1) 未着手 (success_count=0): segment / multi-account-dedup どちらでも、batch_offset=0 に
 *    戻して次の cron で再投入する。まだ送信実績が無く重複防止情報も無いため、最初の
 *    multicast / 最初の per-batch write が in-flight の間に revoke すると最初の 500 人を
 *    二重送信し得る。「Worker が確実に死んでいる」と言える長め (30分) の閾値を使う。
 * 2) multi-account-dedup の途中停滞 (success_count > 0 かつ dedup_progress あり):
 *    dedup_progress が sentIdentKeys を保持するので再投入しても既送は skip され二重送信
 *    しない (idempotent)。dedup は分割送信 (chunking) で 1 chunk あたり高々 ~15s しか
 *    -1 ロックを保持しないので、3分以上 -1 のまま = その chunk を実行していた Worker は
 *    既に死んでいる、と安全に判定できる。よって短い (3分) 閾値で素早く crash recovery
 *    してよい。success_count > 0 だが dedup_progress=NULL の row (resume 機能 deploy 前の
 *    停滞 / 030 migration 直後の在庫) は ID 集合が無く安全に再開できないため両系統とも
 *    対象外にし、手動対応 (D1 で sent に書き換え等) に委ねる。
 */
export async function recoverStalledBroadcasts(db: D1Database): Promise<void> {
  // 進捗ゼロ (success_count=0) の lock 用。idempotency 保護が無いので長め。0.021日 ≈ 30分。
  const STALL_LOCK_REVOKE_DAYS_NO_PROGRESS = 0.021;
  // dedup_progress あり (success_count>0) の再開可能 lock 用。chunking で 1 実行が短いため
  // 安全に短くできる。0.0021日 ≈ 3.0分。cron 間隔(5分)より短いので次の tick で resume。
  const STALL_LOCK_REVOKE_DAYS_RESUMABLE = 0.0021;
  // 1) 未着手 (segment / dedup どちらも対象)
  //    閾値は batch_lock_at (= ロック取得時刻) のみ。created_at にフォールバック
  //    すると jstNow() の `+09:00` suffix で 9 時間ズレるバグが出るので使わない。
  //    マイグレーション 031 で在庫 row には batch_lock_at が backfill 済み。
  await db
    .prepare(
      `UPDATE broadcasts SET batch_offset = 0, batch_lock_at = NULL
       WHERE status = 'sending' AND batch_offset = -1
       AND sent_at IS NULL AND success_count = 0
       AND (segment_conditions IS NOT NULL OR account_ids IS NOT NULL)
       AND batch_lock_at IS NOT NULL
       AND julianday('now', '+9 hours') - julianday(batch_lock_at) > ${STALL_LOCK_REVOKE_DAYS_NO_PROGRESS}`,
    )
    .run();

  // 2) dedup の途中停滞 (success_count > 0 かつ dedup_progress あり) — idempotent に
  //    再開できる row だけを短い閾値で素早く resume する。success_count=0 の row は
  //    系統 1) が長い閾値で扱う。success_count > 0 だが dedup_progress=NULL のケース
  //    (resume 機能 deploy 前の停滞 / 030 migration 直後の在庫) は ID 集合が無く安全な
  //    再開ができず、resume すると全件再送 → 重複配信事故になるため両系統とも対象外。
  //
  //    閾値は batch_lock_at (= ロック取得時刻) のみ。created_at にフォールバック
  //    すると jstNow() の `+09:00` suffix で 9 時間ズレるバグが出るので使わない。
  //    マイグレーション 031 で在庫 row には batch_lock_at が backfill 済み。
  await db
    .prepare(
      `UPDATE broadcasts SET batch_offset = 0, batch_lock_at = NULL
       WHERE status = 'sending' AND batch_offset = -1
       AND sent_at IS NULL
       AND target_type = 'multi-account-dedup'
       AND success_count > 0 AND dedup_progress IS NOT NULL
       AND batch_lock_at IS NOT NULL
       AND julianday('now', '+9 hours') - julianday(batch_lock_at) > ${STALL_LOCK_REVOKE_DAYS_RESUMABLE}`,
    )
    .run();

  // 3) Personalized standard broadcasts are also safely resumable. They use
  // one stable LINE retry key per broadcast+friend+rendered content and check
  // messages_log before each push. Restarting from offset 0 is intentional:
  // logged recipients are skipped, while a push accepted just before a crash
  // is acknowledged by LINE as retry-key 409 and then logged once.
  await db
    .prepare(
      `UPDATE broadcasts SET batch_offset = 0, batch_lock_at = NULL
       WHERE status = 'sending' AND batch_offset = -1
       AND sent_at IS NULL
       AND target_type != 'multi-account-dedup'
       AND segment_conditions IS NOT NULL
       AND instr(replace(message_content, ' ', ''), '{{name}}') > 0
       AND batch_lock_at IS NOT NULL
       AND julianday('now', '+9 hours') - julianday(batch_lock_at) > ${STALL_LOCK_REVOKE_DAYS_RESUMABLE}`,
    )
    .run();

  // 4) Inline scheduled sends (target_type 'tag' / 'all') that were claimed by
  //    processScheduledBroadcasts (scheduled → sending, batch_lock_at = claim
  //    time) but whose invocation was terminated before the first LINE request.
  //    No catch runs in that case, so the row stays 'sending' forever with
  //    batch_offset = 0 and neither segment_conditions nor account_ids — none of
  //    the queue recoveries above match it (#371).
  //    processBroadcastSend clears batch_lock_at right before the first LINE
  //    request, so a row whose LINE outcome is unknown never matches (nor does
  //    an immediate send, which clears it when it claims). The success_count /
  //    line_request_id / messages_log checks are a second line of defence. The
  //    claim must be older than the no-progress threshold (30 min), well beyond
  //    the longest possible cron invocation, so a live send is never revoked.
  //    Retries are bounded: a row is requeued only within 2 hours of
  //    scheduled_at, i.e. at most 3 times for a send that keeps being killed;
  //    afterwards it goes back to 'draft' with a note for the operator. A
  //    requeued row keeps batch_lock_at so that the same deadline is enforced
  //    when it is claimed again (claimScheduledBroadcast).
  //    Cost: one UPDATE per recovery invocation (1,440 minute ticks plus 4
  //    six-hour ticks per day per deployment). It examines only
  //    'sending' rows (idx_broadcasts_status), not the broadcast history, and
  //    writes only stalled rows (at most 4 writes per broadcast: 3 requeues and
  //    the return to draft). The messages_log lookup uses
  //    idx_messages_log_broadcast_id and runs only for matching rows. A
  //    scheduled inline send adds one primary-key UPDATE before the request.
  //    When overdue retries are observed, one additional UPDATE per scheduled
  //    send invocation looks up at most 100 overdue candidates by primary key.
  //    Claim remains one UPDATE per send.
  //    Reads grow linearly with the rows currently in 'sending' (including ones
  //    that can never match, such as unknown-outcome sends left for the
  //    operator): about N examined index entries per invocation, 1,444 x N per
  //    day per deployment. Writes do not grow with N. A narrower (partial)
  //    index would need a migration. D1 billed rows_read / rows_written and
  //    Workers CPU are not measured.
  //    Checked by test/broadcast-recovery-cost.test.ts.
  const stillFresh = `julianday('now') - julianday(scheduled_at) < ${INLINE_REQUEUE_WINDOW_DAYS}`;
  await db
    .prepare(
      `UPDATE broadcasts SET
              status = CASE WHEN ${stillFresh} THEN 'scheduled' ELSE 'draft' END,
              last_error = CASE WHEN ${stillFresh}
                THEN '送信処理が途中で中断されたため、予約配信を再送待ちに戻しました'
                ELSE ?
              END,
              batch_lock_at = CASE WHEN ${stillFresh} THEN batch_lock_at ELSE NULL END
       WHERE status = 'sending' AND batch_offset = 0
       AND target_type IN ('tag', 'all')
       AND segment_conditions IS NULL AND account_ids IS NULL
       AND scheduled_at IS NOT NULL
       AND sent_at IS NULL AND success_count = 0
       AND line_request_id IS NULL AND aggregation_unit IS NULL
       AND batch_lock_at IS NOT NULL
       AND julianday('now', '+9 hours') - julianday(batch_lock_at) > ${STALL_LOCK_REVOKE_DAYS_NO_PROGRESS}
       AND NOT EXISTS (SELECT 1 FROM messages_log ml WHERE ml.broadcast_id = broadcasts.id)`,
    )
    .bind(INLINE_REQUEUE_EXPIRED_ERROR)
    .run();
}

export async function updateBroadcastBatchProgress(
  db: D1Database,
  id: string,
  batchOffset: number,
  additionalSuccess: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE broadcasts SET batch_offset = ?, success_count = success_count + ? WHERE id = ?`,
    )
    .bind(batchOffset, additionalSuccess, id)
    .run();
}

export interface BroadcastStatusCounts {
  /** Persist an incomplete outcome atomically with its terminal status. */
  lastError?: string | null;
  totalCount?: number;
  successCount?: number;
}

export async function updateBroadcastStatus(
  db: D1Database,
  id: string,
  status: BroadcastStatus,
  counts?: BroadcastStatusCounts,
): Promise<void> {
  const fields: string[] = ['status = ?'];
  const values: unknown[] = [status];

  if (status === 'sent') {
    fields.push('sent_at = ?');
    values.push(jstNow());
    // 完了マーカー: dedup_progress を NULL に戻して resume ロジックを無効化する。
    // processMultiAccountDedupBroadcast 内で別 UPDATE として clear すると status='sent'
    // との間で race window が生まれ、その間に Worker crash すると recover 経路が
    // dedup_progress=NULL のまま再投入して全件再送 → 重複配信事故の元になる。
    // status='sent' と同一 UPDATE で原子的に clear する。
    fields.push('dedup_progress = NULL');
    // batch_lock_at もクリア (sent 後は recover の対象外なので影響はないが綺麗に).
    fields.push('batch_lock_at = NULL');
    // 送信が成功した以上、過去の失敗理由 (クォータ不足等) は解消済み。
    if (counts?.lastError === undefined) fields.push('last_error = NULL');
  }
  if (status === 'sending') {
    // 新しい送信試行の開始。前回試行の失敗理由を残すと、今回別の原因で失敗した
    // ときに古い理由 (例: クォータ不足) が実際の原因を偽装する。
    if (counts?.lastError === undefined) fields.push('last_error = NULL');
  }
  // 注: status='draft' では dedup_progress / batch_lock_at をクリアしない。
  // 失敗 rollback (processBroadcastSend の catch) で draft に戻すケースで partial
  // state を捨てると、次回 retry が全件再送 → 重複配信事故になる。resume を成立
  // させるには partial state を保持する必要がある。
  // 「ユーザーが draft を編集して送り直す」場合の clean reset は別途 PUT API 側で
  // 明示的に対応する設計にする (現状未実装。必要になったら追加)。
  if (counts?.lastError !== undefined) {
    fields.push('last_error = ?');
    values.push(counts.lastError);
  }
  if (counts?.totalCount !== undefined) {
    fields.push('total_count = ?');
    values.push(counts.totalCount);
  }
  if (counts?.successCount !== undefined) {
    fields.push('success_count = ?');
    values.push(counts.successCount);
  }

  values.push(id);
  await db
    .prepare(`UPDATE broadcasts SET ${fields.join(', ')} WHERE id = ?`)
    .bind(...values)
    .run();
}

/** 送信失敗理由を記録する (成功時のクリアは updateBroadcastStatus('sent') が行う)。 */
export async function setBroadcastLastError(
  db: D1Database,
  broadcastId: string,
  error: string,
): Promise<void> {
  await db.prepare(`UPDATE broadcasts SET last_error = ? WHERE id = ?`)
    .bind(error, broadcastId)
    .run();
}

export async function updateBroadcastFailedAccountIds(
  db: D1Database,
  broadcastId: string,
  failedAccountIds: string[],
): Promise<void> {
  await db.prepare(`UPDATE broadcasts SET failed_account_ids = ? WHERE id = ?`)
    .bind(JSON.stringify(failedAccountIds), broadcastId)
    .run();
}
