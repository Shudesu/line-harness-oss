import { getOutboundConfig, sendOutboundWebhook } from '../lib/outbound-url.js';
import { extractFlexAltText } from '../utils/flex-alt-text.js';

/**
 * イベントバス — システム内イベントの発火と処理
 *
 * イベント発生時に以下を実行:
 * 1. アクティブな送信Webhookへ通知
 * 2. スコアリングルール適用
 * 3. 自動化ルール(IF-THEN)実行
 */

import {
  getActiveOutgoingWebhooksByEvent,
  applyScoring,
  getActiveAutomationsByEvent,
  createAutomationLog,
  normalizeAutomationAction,
  removeTagFromFriend,
  enrollFriendInScenario,
  jstNow,
  getFriendById,
  getFriendScore,
  getLineAccountById,
  resolveDefaultLineAccount,
  getCompletedIdempotencyKeys,
  recordIdempotencyKeyCompleted,
} from '@line-crm/db';
import { deriveIdempotentId } from './idempotency.js';
import { runIdempotentLineSend } from './idempotent-line-send.js';
import { LineClient } from '@line-crm/line-sdk';
import type { Message } from '@line-crm/line-sdk';
import { sendAdConversions } from './ad-conversion.js';
import { keywordMatches } from './keyword-match.js';
import {
  claimTagEffects,
  createTagAutomationDispatch,
  resolveTagEventAccount,
  tagChangeKey,
  type TagAutomationDispatch,
} from './tag-automation-context.js';

/**
 * Optional idempotent dispatch. `operationId` names one logical operation
 * (derived from the caller's Idempotency-Key). When the same event is fired
 * again for the same operation — a retry after a failed attempt — each
 * effect that already finished is skipped:
 *   - scoring:    the ledger row ID is derived per rule; a repeat adds nothing
 *   - automation: the log row ID is derived per automation; a logged
 *                 automation is not run again (one that died mid-way runs
 *                 again as a whole). Each keyed send action additionally has
 *                 its own persisted state/retry key and immutable payload;
 *                 an in-flight send is never reclaimed, and an unresolved
 *                 send at/after 24h requires manual review.
 *   - webhook:    a delivery is recorded only after it got 2xx, and a
 *                 recorded delivery is not sent again. There is no "sending"
 *                 state: anything not recorded is sent, so a delivery is
 *                 never lost, and may repeat when the record is lost or two
 *                 attempts overlap. Every delivery carries X-Webhook-Event-Id
 *                 so the receiver can drop repeats.
 * Without it every call runs every effect, as before.
 */
export interface EventDispatchOptions {
  operationId?: string;
}

export interface EventPayload {
  friendId?: string;
  eventData?: Record<string, unknown>;
  conversionEventName?: string;
  conversionValue?: number;
  replyToken?: string;
}

/**
 * Fire an event and run all registered handlers.
 *
 * Execution is split into two sequential phases so that score_threshold
 * conditions in automation rules see the score already updated by this event:
 *
 *   Phase 1 (concurrent): outgoing webhooks + scoring
 *   Phase 2 (concurrent): automations + notifications, with currentScore injected
 */
export async function fireEvent(
  db: D1Database,
  eventType: string,
  payload: EventPayload,
  lineAccessToken?: string,
  lineAccountId?: string | null,
  dispatch: TagAutomationDispatch = createTagAutomationDispatch(),
  options?: EventDispatchOptions,
): Promise<void> {
  const operationId = options?.operationId;
  if (eventType === 'tag_change' && payload.friendId) {
    const tagId = payload.eventData?.tagId;
    const action = payload.eventData?.action;
    if (typeof tagId === 'string' && typeof action === 'string') {
      const key = tagChangeKey(payload.friendId, tagId, action);
      if (dispatch.events.has(key)) return;
      // Manual tag requests reach the event bus without the automatic helper;
      // include their initial mutation so a remove/add automation cannot repeat it.
      claimTagEffects(dispatch, key);
      dispatch.events.add(key);
    }
    const account = await resolveTagEventAccount(db, payload.friendId, lineAccountId);
    lineAccessToken = account.accessToken;
    lineAccountId = account.accountId;
  }
  // Phase 1: fire webhooks, apply scoring rules, and ad conversion postback concurrently.
  const phase1: Promise<unknown>[] = [
    operationId
      ? fireOutgoingWebhooks(db, eventType, payload, undefined, operationId)
      : fireOutgoingWebhooks(db, eventType, payload),
    operationId ? processScoring(db, eventType, payload, operationId) : processScoring(db, eventType, payload),
  ];
  if (payload.friendId && payload.conversionEventName) {
    phase1.push(
      sendAdConversions(db, payload.friendId, payload.conversionEventName, payload.conversionValue),
    );
  }
  const phase1Results = await Promise.allSettled(phase1);
  if (operationId) {
    const failure = phase1Results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }

  // Build an enriched payload with the freshly-updated score.
  const enrichedPayload: EventPayload = payload.friendId
    ? {
        ...payload,
        eventData: {
          ...payload.eventData,
          currentScore: await getFriendScore(db, payload.friendId),
        },
      }
    : payload;

  // Phase 2: evaluate automations.
  if (operationId) {
    await processAutomations(db, eventType, enrichedPayload, lineAccessToken, lineAccountId, dispatch, operationId);
  } else {
    await processAutomations(db, eventType, enrichedPayload, lineAccessToken, lineAccountId, dispatch);
  }
}

/**
 * 送信Webhookへの通知。fireEvent の Phase 1 で呼ばれるほか、friend を伴わない
 * システムイベント (quota_alert 等) の単独発火にも使う (services/quota-alert.ts)。
 * 失敗はすべて握りつぶす (best-effort)。戻り値は 2xx で受理された配信数 —
 * 呼び出し元 (quota-alert 等) が「実際に届いたか」を記録に反映できるようにする。
 * prefetched: 呼び出し元が購読者リストを取得済みなら渡すと再クエリを省ける。
 */
export async function fireOutgoingWebhooks(
  db: D1Database,
  eventType: string,
  payload: EventPayload,
  prefetched?: Awaited<ReturnType<typeof getActiveOutgoingWebhooksByEvent>>,
  operationId?: string,
): Promise<number> {
  let delivered = 0;
  try {
    const webhooks = prefetched ?? (await getActiveOutgoingWebhooksByEvent(db, eventType));
    // Idempotent dispatch: skip deliveries already recorded as 2xx for this
    // operation. If the records cannot be read, send (never lose a delivery).
    const deliveryScope = operationId ? `event-webhook:${eventType}:${operationId}` : undefined;
    const alreadyDelivered = deliveryScope && webhooks.length > 0
      ? await getCompletedIdempotencyKeys(db, deliveryScope).catch((err) => {
          console.error('送信Webhookの配信記録の確認に失敗:', err);
          return new Set<string>();
        })
      : undefined;
    for (const wh of webhooks) {
      if (alreadyDelivered?.has(wh.id)) continue;
      try {
        const body = JSON.stringify({
          event: eventType,
          timestamp: jstNow(),
          data: payload,
        });

        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (operationId) {
          headers['X-Webhook-Event-Id'] = await deriveIdempotentId(operationId, 'event-webhook', eventType, wh.id);
        }

        // HMAC署名（シークレットがある場合）
        if (wh.secret) {
          const encoder = new TextEncoder();
          const key = await crypto.subtle.importKey(
            'raw',
            encoder.encode(wh.secret),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign'],
          );
          const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
          const hexSignature = Array.from(new Uint8Array(signature))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
          headers['X-Webhook-Signature'] = hexSignature;
        }

        const res = await sendOutboundWebhook(wh.url, { method: 'POST', headers, body });
        if (res.ok) {
          delivered += 1;
          if (deliveryScope) {
            await recordIdempotencyKeyCompleted(db, deliveryScope, wh.id, Date.now()).catch((err) => {
              console.error(`送信Webhook ${wh.id} の配信記録に失敗:`, err);
            });
          }
        } else {
          console.error(`送信Webhook ${wh.id} への通知失敗: HTTP ${res.status}`);
        }
      } catch (err) {
        console.error(`送信Webhook ${wh.id} への通知失敗:`, err);
      }
    }
  } catch (err) {
    console.error('fireOutgoingWebhooks error:', err);
  }
  return delivered;
}

/** スコアリングルール適用 */
async function processScoring(
  db: D1Database,
  eventType: string,
  payload: EventPayload,
  operationId?: string,
): Promise<void> {
  if (!payload.friendId) return;
  try {
    if (operationId) {
      await applyScoring(db, payload.friendId, eventType, (ruleId) =>
        deriveIdempotentId(operationId, 'event-score', eventType, ruleId));
    } else {
      await applyScoring(db, payload.friendId, eventType);
    }
  } catch (err) {
    console.error('processScoring error:', err);
    if (operationId) throw err;
  }
}

/** 自動化ルール(IF-THEN)実行 */
async function processAutomations(
  db: D1Database,
  eventType: string,
  payload: EventPayload,
  lineAccessToken?: string,
  lineAccountId?: string | null,
  dispatch: TagAutomationDispatch = createTagAutomationDispatch(),
  operationId?: string,
): Promise<void> {
  try {
    const allAutomations = await getActiveAutomationsByEvent(db, eventType);
    // Filter by account: match this account's automations + unassigned (backward compat)
    const automations = allAutomations.filter(
      (a) => !a.line_account_id || a.line_account_id === lineAccountId || (eventType !== 'tag_change' && !lineAccountId),
    );

    for (const automation of automations) {
      const conditions = JSON.parse(automation.conditions) as Record<string, unknown>;
      const actions = JSON.parse(automation.actions) as Array<{ type: string; params: Record<string, string> }>;

      // 条件チェック（簡易版: 条件が空なら常にマッチ）
      if (!matchConditions(conditions, payload, eventType)) continue;

      // Idempotent dispatch: an automation already logged for this operation
      // has run to the end (its log row is written last) — do not run it again.
      // Checked right before each run, so a log written meanwhile by an
      // overlapping attempt of the same operation is seen.
      const logId = operationId
        ? await deriveIdempotentId(operationId, 'event-automation', eventType, automation.id)
        : undefined;
      if (logId && (await db.prepare(`SELECT id FROM automation_logs WHERE id = ?`).bind(logId).first())) continue;

      const results: Array<{ action: string; success: boolean; error?: string }> = [];

      for (const [actionIndex, storedAction] of (actions as unknown[]).entries()) {
        // Stored rows may hold the historical flat shape ({ type, tagId }).
        // An action that cannot be normalized can never succeed, so it is
        // recorded as a failure here and is not treated as a retryable send.
        let action: ReturnType<typeof normalizeAutomationAction>;
        try {
          action = normalizeAutomationAction(storedAction);
        } catch (err) {
          const storedType = (storedAction as { type?: unknown } | null)?.type;
          results.push({
            action: typeof storedType === 'string' ? storedType : 'invalid',
            success: false,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        try {
          const sendId = operationId && action.type === 'send_message'
            ? await deriveIdempotentId(operationId, 'event-send', eventType, automation.id, String(actionIndex))
            : undefined;
          await executeAction(db, action, payload, lineAccessToken, lineAccountId, dispatch, sendId);
          results.push({ action: action.type, success: true });
        } catch (err) {
          // Do not write a terminal automation log over a pending/failed keyed
          // send: the caller must see the conflict or retryable failure.
          if (operationId && action.type === 'send_message') throw err;
          const errorMsg = err instanceof Error ? err.message : String(err);
          results.push({ action: action.type, success: false, error: errorMsg });
        }
      }

      const allSuccess = results.every((r) => r.success);
      const anySuccess = results.some((r) => r.success);

      await createAutomationLog(db, {
        automationId: automation.id,
        friendId: payload.friendId,
        eventData: JSON.stringify(payload.eventData ?? {}),
        actionsResult: JSON.stringify(results),
        status: allSuccess ? 'success' : anySuccess ? 'partial' : 'failed',
        ...(logId ? { id: logId } : {}),
      });
    }
  } catch (err) {
    console.error('processAutomations error:', err);
    if (operationId) throw err;
  }
}

/** 条件マッチング */
function matchConditions(
  conditions: Record<string, unknown>,
  payload: EventPayload,
  eventType: string,
): boolean {
  // 条件が空 → 常にマッチ
  if (Object.keys(conditions).length === 0) return true;

  // score_threshold チェック
  if (conditions.score_threshold !== undefined && payload.eventData) {
    const currentScore = payload.eventData.currentScore as number | undefined;
    if (currentScore !== undefined && currentScore < (conditions.score_threshold as number)) {
      return false;
    }
  }

  // tag_id チェック
  if (conditions.tag_id !== undefined && payload.eventData) {
    if (payload.eventData.tagId !== conditions.tag_id) return false;
  }

  // keyword チェック（message_received / postback_received イベント用）
  if (conditions.keyword !== undefined && payload.eventData) {
    const text = payload.eventData.text as string | undefined;
    if (!text) return false;
    // Only human message text shares auto-reply/inbox normalization. Postback
    // data is opaque, and event payloads/logs must retain the original input.
    if (eventType === 'message_received' && typeof conditions.keyword === 'string') {
      if (!keywordMatches({ keyword: conditions.keyword, match_type: 'contains' }, text, { normalizeText: true })) return false;
    } else if (!text.includes(conditions.keyword as string)) return false;
  }

  // keyword_exact（完全一致）
  if (conditions.keyword_exact) {
    const rawText = payload.eventData?.text as string | undefined;
    if (eventType === 'message_received' && typeof conditions.keyword_exact === 'string') {
      if (!keywordMatches({ keyword: conditions.keyword_exact, match_type: 'exact' }, rawText || '', { normalizeText: true })) return false;
    } else if ((rawText || '').trim() !== conditions.keyword_exact) return false;
  }

  return true;
}

/** アクション実行 */
export async function executeAction(
  db: D1Database,
  action: { type: string; params: Record<string, string> },
  payload: EventPayload,
  lineAccessToken?: string,
  lineAccountId?: string | null,
  dispatch: TagAutomationDispatch = createTagAutomationDispatch(),
  sendId?: string,
): Promise<void> {
  const friendId = payload.friendId;
  if (!friendId && action.type !== 'send_webhook') {
    throw new Error('friendId is required for this action');
  }

  switch (action.type) {
    case 'add_tag': {
      // Dynamic import avoids introducing a static event-bus ↔ tag-helper cycle.
      const { attachTagAndFireSideEffects } = await import('./friend-tag-attach.js');
      await attachTagAndFireSideEffects(db, friendId!, action.params.tagId, undefined, {
        lineAccountId,
        dispatch,
      });
      break;
    }

    case 'remove_tag':
      await removeTagFromFriend(db, friendId!, action.params.tagId);
      break;

    case 'start_scenario':
      await enrollFriendInScenario(db, friendId!, action.params.scenarioId);
      break;

    case 'send_message': {
      if (!lineAccessToken || !friendId) throw new Error('LINE account credentials are unavailable for this action');
      const friend = await getFriendById(db, friendId);
      if (!friend) break;
      const lineClient = new LineClient(lineAccessToken);

      // template_id が set なら templates から content/type を resolve、
      // なければ inline params を使う。template が見つからない (削除済 等) は
      // inline fallback (content が空なら下流の JSON.parse が throw → automation
      // 全体は partial 扱い)。
      let resolvedType = action.params.messageType || 'text';
      let resolvedContent = action.params.content ?? '';
      const tplId = action.params.template_id;
      if (tplId) {
        const { getTemplateById } = await import('@line-crm/db');
        const tpl = await getTemplateById(db, tplId);
        if (tpl) {
          resolvedType = tpl.message_type;
          resolvedContent = tpl.message_content;
        }
      }

      // 自動応答・シナリオと同じく、送信前にテンプレート変数を展開する。
      // 変数を含まない本文は DB を追加で引かず、そのまま送る。
      const hasVariables = resolvedContent.includes('{{');
      // Dynamic import avoids introducing a static event-bus ↔ step-delivery cycle.
      const { cleanEmptyNodes, expandVariables, resolveMetadata } = await import('./step-delivery.js');
      if (hasVariables) {
        const { WORKER_URL, REQUEST_ORIGIN } = getOutboundConfig();
        // アカウントを引けなくても送信は止めない ({{form_url:}} を置換しないだけ)。
        const account = resolvedContent.includes('{{form_url:')
          ? await (lineAccountId ? getLineAccountById(db, lineAccountId) : resolveDefaultLineAccount(db)).catch(() => null)
          : null;
        resolvedContent = expandVariables(
          resolvedContent,
          { ...friend, metadata: await resolveMetadata(db, friend) },
          WORKER_URL || REQUEST_ORIGIN,
          resolvedType,
          account?.liff_id,
        );
      }

      let msg: Message;
      let logContent: string;
      if (resolvedType === 'flex') {
        const contents = JSON.parse(resolvedContent);
        // 値のない変数が残す空の text は LINE に拒否されるので取り除く。
        if (hasVariables) cleanEmptyNodes(contents);
        msg = { type: 'flex', altText: action.params.altText || extractFlexAltText(contents), contents };
        logContent = JSON.stringify(contents);
      } else if (resolvedType === 'image') {
        // template に "originalContentUrl" / "previewImageUrl" を持つ JSON が入る前提。
        // parse 失敗時は text fallback ではなく throw → automation 側で partial 扱いにする。
        const parsed = JSON.parse(resolvedContent) as { originalContentUrl: string; previewImageUrl: string };
        msg = {
          type: 'image',
          originalContentUrl: parsed.originalContentUrl,
          previewImageUrl: parsed.previewImageUrl,
        };
        logContent = JSON.stringify(parsed);
      } else {
        msg = { type: 'text', text: resolvedContent };
        logContent = resolvedContent;
      }

      if (sendId) {
        // Keyed API events use push (reply has no retry-key guarantee). The
        // request and stable log ID survive overlapping API lease owners.
        await runIdempotentLineSend(db, {
          id: sendId, retryKey: sendId, accessToken: lineAccessToken,
          accountId: lineAccountId ?? null, to: friend.line_user_id, messages: [msg],
        }, async ([sent]) => {
          const content = sent.type === 'text' ? sent.text
            : sent.type === 'flex' ? JSON.stringify(sent.contents) : JSON.stringify(sent);
          await logOutgoingMessage(db, {
            id: sendId, friendId, messageType: sent.type, content,
            deliveryType: 'push', source: 'automation', lineAccountId,
          });
        });
        break;
      }

      let deliveryType: 'reply' | 'push';
      if (payload.replyToken) {
        try {
          await lineClient.replyMessage(payload.replyToken, [msg]);
          payload.replyToken = undefined;
          deliveryType = 'reply';
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const isTokenError = errMsg.includes('400') || errMsg.includes('Invalid reply token');
          if (isTokenError) {
            await lineClient.pushMessage(friend.line_user_id, [msg]);
            deliveryType = 'push';
          } else {
            throw err;
          }
        }
      } else {
        await lineClient.pushMessage(friend.line_user_id, [msg]);
        deliveryType = 'push';
      }

      // log は実際に送信した msg の type を反映する。msgType が 'image' 等で
      // else 経路に入った場合、actual message は text なので 'text' で記録すべき。
      // params の messageType をそのまま使うと admin 側で画像/Flex プレースホルダ
      // が出てしまう。
      await logOutgoingMessage(db, {
        friendId,
        messageType: msg.type,
        content: logContent,
        deliveryType,
        source: 'automation',
        lineAccountId,
      });
      break;
    }

    case 'send_webhook': {
      const url = action.params.url;
      if (url) {
        await sendOutboundWebhook(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ friendId, ...payload.eventData }),
        });
      }
      break;
    }

    case 'switch_rich_menu': {
      if (!lineAccessToken || !friendId) throw new Error('LINE account credentials are unavailable for this action');
      const friend = await db
        .prepare('SELECT line_user_id FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ line_user_id: string }>();
      if (!friend) break;
      const lineClient = new LineClient(lineAccessToken);
      await lineClient.linkRichMenuToUser(friend.line_user_id, action.params.richMenuId);
      break;
    }

    case 'remove_rich_menu': {
      if (!lineAccessToken || !friendId) throw new Error('LINE account credentials are unavailable for this action');
      const friend = await db
        .prepare('SELECT line_user_id FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ line_user_id: string }>();
      if (!friend) break;
      const lineClient = new LineClient(lineAccessToken);
      await lineClient.unlinkRichMenuFromUser(friend.line_user_id);
      break;
    }

    case 'set_metadata': {
      if (!friendId) break;
      const existing = await db
        .prepare('SELECT metadata FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ metadata: string }>();
      const current = JSON.parse(existing?.metadata || '{}') as Record<string, unknown>;
      // {{message}} を受信メッセージ内容に置換してからパース
      // JSON文字列内に埋め込むため、JSON仕様に準拠して全制御文字をエスケープ
      const escapeForJsonString = (s: string): string =>
        s
          .replace(/\\/g, '\\\\')
          .replace(/"/g, '\\"')
          .replace(/\n/g, '\\n')
          .replace(/\r/g, '\\r')
          .replace(/\t/g, '\\t')
          .replace(/[\u0000-\u001f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
      const messageText = (payload.eventData?.text as string | undefined) || '';
      const raw = (action.params.data || '{}')
        .replace(/\{\{message\}\}/g, escapeForJsonString(messageText));
      const patch = JSON.parse(raw) as Record<string, unknown>;
      const merged = { ...current, ...patch };
      await db
        .prepare('UPDATE friends SET metadata = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(merged), jstNow(), friendId)
        .run();
      break;
    }

    default:
      console.warn(`未知のアクションタイプ: ${action.type}`);
  }
}

/** 送信ログ。キーなしは従来どおりbest-effort、キー付きは失敗を呼出元へ返す。 */
export async function logOutgoingMessage(
  db: D1Database,
  params: {
    /** Keyed send log: stable ID and strict failure propagation. */
    id?: string;
    friendId: string;
    messageType: string;
    content: string;
    deliveryType: 'reply' | 'push';
    source: string;
    lineAccountId?: string | null;
  },
): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT ${params.id ? 'OR IGNORE ' : ''}INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, delivery_type, source, line_account_id, created_at)
         VALUES (?, ?, 'outgoing', ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      )
      .bind(
        params.id ?? crypto.randomUUID(),
        params.friendId,
        params.messageType,
        params.content,
        params.deliveryType,
        params.source,
        params.lineAccountId ?? null,
        jstNow(),
      )
      .run();
  } catch (err) {
    console.error('logOutgoingMessage failed:', err);
    if (params.id) throw err;
  }
}
