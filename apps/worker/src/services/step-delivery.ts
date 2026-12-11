import { recordStepDeliveryError, describeStepDeliveryError } from './step-delivery-errors.js';
import { parseMessageGroup, packMessageItems } from '@line-crm/shared';
import { buildMessages, messagesToLogPayload } from './message-group.js';
import { extractFlexAltText } from '../utils/flex-alt-text.js';
import {
  getFriendScenariosDueForDelivery,
  getScenarioSteps,
  advanceFriendScenario,
  completeFriendScenario,
  claimFriendScenarioForDelivery,
  isScenarioDeliveryCurrent,
  releaseFriendScenarioClaim,
  recoverStuckDeliveries,
  pauseFriendScenarioDelivery,
  getFriendById,
  getLineAccountById,
  resolveDefaultLineAccount,
  jstNow,
  computeNextDeliveryAt,
  resolveStepContent,
  addTagToFriend,
  type DeliveryMode,
  type Friend,
} from '@line-crm/db';
import type { LineClient } from '@line-crm/line-sdk';
import type { Message } from '@line-crm/line-sdk';
import { jitterDeliveryTime, addJitter, sleep } from './stealth.js';
import { getQuotaUsage, quotaEnabled, type QuotaEnv } from './quota.js';
import { fireEvent } from './event-bus.js';

/**
 * Replace template variables in message content.
 *
 * Supported variables:
 * - {{name}}                → friend's display name
 * - {{uid}}                 → friend's user UUID
 * - {{friend_id}}           → friend's internal ID
 * - {{auth_url:CHANNEL_ID}} → full /auth/line URL with uid for cross-account linking
 * - {{form_url:FORM_ID}}   → フォームの公開 URL（LIFF）。`liffId` を渡したときだけ展開する
 * - {{metadata.KEY}}       → friend's metadata value (from form responses etc.)
 */
export function expandVariables(
  content: string,
  friend: { id: string; display_name: string | null; user_id: string | null; ref_code?: string | null; metadata?: Record<string, unknown> | string | null },
  apiOrigin?: string,
  messageType?: string,
  liffId?: string | null,
): string {
  const group = parseMessageGroup(content);
  if (group) return packMessageItems(group.map(item => ({ ...item, messageContent: expandVariables(item.messageContent, friend, apiOrigin, item.messageType, liffId) }))).messageContent;
  // Substitutions inside JSON strings must keep quotes, slashes and newlines escaped.
  const encode = (value: string) => messageType === 'flex' || messageType === 'image' ? JSON.stringify(value).slice(1, -1) : value;
  let result = content;
  result = result.replace(/\{\{name\}\}/g, () => encode(friend.display_name || ''));
  result = result.replace(/\{\{uid\}\}/g, () => encode(friend.user_id || ''));
  result = result.replace(/\{\{friend_id\}\}/g, () => encode(friend.id));
  result = result.replace(/\{\{ref\}\}/g, () => encode(friend.ref_code || ''));
  // Conditional block: {{#if_ref}}...{{/if_ref}} — only shown if ref_code exists
  if (friend.ref_code) {
    result = result.replace(/\{\{#if_ref\}\}([\s\S]*?)\{\{\/if_ref\}\}/g, '$1');
  } else {
    result = result.replace(/\{\{#if_ref\}\}[\s\S]*?\{\{\/if_ref\}\}/g, '');
  }
  // Metadata variables: {{metadata.KEY}} → value from friend's metadata
  const meta = friend.metadata
    ? (typeof friend.metadata === 'string' ? JSON.parse(friend.metadata) as Record<string, unknown> : friend.metadata)
    : {};
  // Conditional block: {{#if_metadata.KEY}}...{{/if_metadata.KEY}} — only shown if metadata key has a value
  // When inside JSON arrays, removes the element and fixes trailing/leading commas
  result = result.replace(/\{\{#if_metadata\.([^}]+)\}\}([\s\S]*?)\{\{\/if_metadata\.\1\}\}/g, (_match, key, inner) => {
    const val = meta[key];
    if (val == null || val === '') return '';
    return inner;
  });
  // Clean up broken JSON commas from removed conditional blocks (e.g. ",," or "[," or ",]").
  // Flex only: this is JSON repair — running it on plain text silently rewrote
  // user-authored bodies containing ",," / "[," / ",]" (bug present since initial release).
  if (messageType === 'flex') {
    result = result.replace(/,\s*,/g, ',');
    result = result.replace(/\[\s*,/g, '[');
    result = result.replace(/,\s*\]/g, ']');
  }
  result = result.replace(/\{\{metadata\.([^}]+)\}\}/g, (_match, key) => {
    const val = meta[key];
    if (val == null) return '';
    return encode(Array.isArray(val) ? val.join(', ') : String(val));
  });
  // {{form_url:FORM_ID}} → フォームの公開 URL。
  //
  // ホスト直下（`<worker>/?page=form&id=...`）では liff.init が完了せず
  // 「永遠に読み込み中」になるので、必ず liff.line.me 経由にする。
  // liffId が無い（LIFF 未設定）ときは **置換しない** — {{auth_url:}} が
  // apiOrigin 無しのとき置換しないのと同じ規約。空文字にすると
  // 「リンクが消えたメッセージ」が本人に届いてしまい、気づけない。
  if (liffId) {
    result = result.replace(/\{\{form_url:([^}]+)\}\}/g, (_match, formId) => {
      return encode(`https://liff.line.me/${liffId}?page=form&id=${String(formId).trim()}`);
    });
  }
  if (apiOrigin) {
    result = result.replace(/\{\{auth_url:([^}]+)\}\}/g, (_match, channelId) => {
      const params = new URLSearchParams({ account: channelId, ref: 'cross-link' });
      if (friend.user_id) params.set('uid', friend.user_id);
      return encode(`${apiOrigin}/auth/line?${params.toString()}`);
    });
  }
  return result;
}

/**
 * Resolve metadata for a friend, merging across all UUID-linked records.
 * Falls back to the friend's own metadata if no user_id.
 */
export async function resolveMetadata(
  db: D1Database,
  friend: { user_id?: string | null; metadata?: string | null },
): Promise<Record<string, unknown>> {
  // If friend has a UUID, merge metadata from all linked records
  if (friend.user_id) {
    const { getMergedMetadataByUserId } = await import('@line-crm/db');
    return getMergedMetadataByUserId(db, friend.user_id);
  }
  // Fallback: parse own metadata
  if (friend.metadata) {
    try { return JSON.parse(friend.metadata); } catch { return {}; }
  }
  return {};
}

const MAX_SENDS_PER_CRON = 40; // CF Free plan: 50 subrequests limit (margin for other jobs)
const MAX_ATTEMPTS_PER_CRON = 40; // condition skips/errors also consume CPU and D1 work

export function getLineApiErrorStatus(err: unknown): number | null {
  if (!(err instanceof Error)) return null;
  const match = err.message.match(/^LINE API error:\s+(\d{3})\b/);
  return match ? Number(match[1]) : null;
}

export function isPermanentLineDeliveryError(err: unknown): boolean {
  const status = getLineApiErrorStatus(err);
  const monthlyLimit = status === 429 && describeStepDeliveryError(err).reason === 'monthly_message_limit';
  return monthlyLimit || (status !== null && status >= 400 && status < 500 && ![408, 409, 429].includes(status));
}

export async function processStepDeliveries(
  db: D1Database,
  lineClient: LineClient,
  workerUrl?: string,
  quotaEnv?: QuotaEnv,
): Promise<void> {
  // Crash recovery: a claim (active→delivering) that never got released means
  // the worker died mid-delivery — without this, the enrollment is stranded
  // forever because the due query only picks up 'active' rows. Reclaim after
  // 5 minutes (at-least-once: a crash after the LINE push but before advance
  // re-sends that step once).
  const recovered = await recoverStuckDeliveries(db);
  if (recovered > 0) {
    console.warn(`[step-delivery] recovered ${recovered} stuck 'delivering' enrollment(s)`);
  }

  // Enrollments stay untouched; the next tick re-evaluates once under quota.
  // While a monthly limit is configured, this tick's sends are additionally
  // capped to the remaining budget (max - used), computed once up front — no
  // per-send re-query. Without that cap a tick could overshoot the limit by
  // up to MAX_SENDS_PER_CRON deliveries. A friends-only limit keeps the
  // previous behavior (block when exceeded, otherwise the full batch size).
  let sendBudget = MAX_SENDS_PER_CRON;
  if (quotaEnv && quotaEnabled(quotaEnv)) {
    const usage = await getQuotaUsage(db, quotaEnv);
    if (usage.exceeded) return;
    if (usage.monthlyMessages.max > 0) {
      sendBudget = Math.min(sendBudget, usage.monthlyMessages.max - usage.monthlyMessages.used);
      if (sendBudget <= 0) return;
    }
  }

  const now = jstNow();
  const dueFriendScenarios = await getFriendScenariosDueForDelivery(db, now);

  let sendCount = 0;
  let attemptCount = 0;
  for (let i = 0; i < dueFriendScenarios.length; i++) {
    if (sendCount >= sendBudget || attemptCount >= MAX_ATTEMPTS_PER_CRON) break;
    const fs = dueFriendScenarios[i];
    attemptCount++;
    // Filled in by processSingleDelivery once the delivery account is known,
    // so a failure diagnostic is filed under that account.
    const deliveryContext: StepDeliveryContext = { lineAccountId: null };
    try {
      // Stealth: add small random delay between deliveries to avoid burst patterns
      if (i > 0) {
        await sleep(addJitter(50, 200));
      }
      const sent = await processSingleDelivery(db, lineClient, fs, workerUrl, deliveryContext);
      if (sent) sendCount++;
    } catch (err) {
      console.error(`Error processing friend_scenario ${fs.id}:`, err);
      // A permanent LINE 4xx (invalid/unreachable recipient, invalid payload,
      // unauthorized channel, etc.) must not be recovered and retried forever.
      // 408/409 and rate-limit 429 retain the existing recovery. A confirmed
      // monthly-quota 429 needs operator review before resuming stale steps.
      if (isPermanentLineDeliveryError(err)) {
        await pauseFriendScenarioDelivery(db, fs.id);
        console.warn(
          `[step-delivery] paused enrollment=${fs.id} after LINE ${getLineApiErrorStatus(err)} requiring operator review`,
        );
      }
      await recordStepDeliveryError(db, fs.id, err, deliveryContext.lineAccountId);
      // Continue with next one.
    }
  }
}

/**
 * Resolve the account-specific friend that an account-bound scenario may
 * safely message.
 *
 * - Same-account enrollment: use it directly.
 * - UUID-linked cross-account enrollment: use the friend row belonging to the
 *   scenario account.
 * - OAuth-before-webhook legacy row (line_account_id NULL): the row's LINE user
 *   id was issued in the scenario account context, so allow one attempt with
 *   the scenario token. A permanent 4xx pauses it.
 * - A friend explicitly belonging to another account is never sent through a
 *   fallback/default token when no linked destination exists.
 */
export async function resolveScenarioDeliveryFriend(
  db: D1Database,
  enrolledFriend: Friend,
  scenarioAccountId: string | null,
): Promise<Friend | null> {
  if (!scenarioAccountId || enrolledFriend.line_account_id === scenarioAccountId) {
    return enrolledFriend;
  }

  if (enrolledFriend.user_id) {
    const linked = await db
      .prepare(
        `SELECT * FROM friends
         WHERE user_id = ? AND line_account_id = ?
         ORDER BY is_following DESC, updated_at DESC
         LIMIT 1`,
      )
      .bind(enrolledFriend.user_id, scenarioAccountId)
      .first<Friend>();
    if (linked) return linked.is_following ? linked : null;
  }

  return enrolledFriend.line_account_id === null ? enrolledFriend : null;
}

/** Out-parameter: what a delivery attempt resolved before it returned or threw. */
interface StepDeliveryContext {
  lineAccountId: string | null;
}

async function processSingleDelivery(
  db: D1Database,
  lineClient: LineClient,
  fs: {
    id: string;
    friend_id: string;
    scenario_id: string;
    current_step_order: number;
    status: string;
    next_delivery_at: string | null;
    started_at: string;
  },
  workerUrl?: string,
  context?: StepDeliveryContext,
): Promise<boolean> {
  // Optimistic lock: claim this delivery (prevents duplicate sends from parallel workers)
  const claimToken = await claimFriendScenarioForDelivery(db, fs.id, fs.current_step_order);
  if (!claimToken) return false;
  const claim = { id: fs.id, current_step_order: fs.current_step_order, token: claimToken };

  const enrolledFriend = await getFriendById(db, fs.friend_id);
  if (!enrolledFriend) {
    await completeFriendScenario(db, fs.id);
    return false;
  }

  // Fetch scenario account together with delivery_mode. Account-bound
  // scenarios must use that account's friend identity and token.
  const scenarioRow = await db
    .prepare(`SELECT delivery_mode, line_account_id FROM scenarios WHERE id = ?`)
    .bind(fs.scenario_id)
    .first<{ delivery_mode: DeliveryMode; line_account_id: string | null }>();
  if (!scenarioRow) {
    await completeFriendScenario(db, fs.id);
    return false;
  }

  const friend = await resolveScenarioDeliveryFriend(
    db,
    enrolledFriend,
    scenarioRow.line_account_id,
  );
  if (!friend) {
    await pauseFriendScenarioDelivery(db, fs.id);
    console.warn(
      `[step-delivery] paused enrollment=${fs.id}: no following friend for scenario account=${scenarioRow.line_account_id}`,
    );
    return false;
  }
  if (!friend.is_following) {
    await completeFriendScenario(db, fs.id);
    return false;
  }
  // 実際に配信するアカウント。シナリオに紐づけがあればそれ、無ければ友だちの所属。
  const deliveryAccountId = scenarioRow.line_account_id ?? friend.line_account_id ?? null;
  if (context) context.lineAccountId = deliveryAccountId;

  // Get all steps for this scenario
  const steps = await getScenarioSteps(db, fs.scenario_id);
  if (steps.length === 0) {
    await completeFriendScenario(db, fs.id);
    return false;
  }

  // computeNextDeliveryAt は「JST clock-time を UTC として表現する Date」前提
  // (setHours/getDate が JST clock 通りに動くようにオフセット済みの Date)。
  // fs.started_at は "+09:00" 付き ISO で本物の UTC instant として parse されるため、
  // +9h ずらして JST clock-time 表現に揃える必要がある。
  const enrolledAtDate = new Date(new Date(fs.started_at).getTime() + 9 * 60 * 60_000);
  const nowJstDate = new Date(Date.now() + 9 * 60 * 60_000);
  const nextDeliveryFor = (step: { delay_minutes: number; offset_days: number | null; offset_minutes: number | null; delivery_time: string | null }): Date =>
    computeNextDeliveryAt(
      { delivery_mode: scenarioRow.delivery_mode },
      step,
      { enrolledAt: enrolledAtDate, previousDeliveredAt: nowJstDate, now: nowJstDate },
    );

  // Steps are sorted by step_order but may not be contiguous (e.g., 1, 3, 5 after deletions).
  // Find the next step whose step_order > current_step_order.
  const currentStep = steps.find((s) => s.step_order > fs.current_step_order);

  if (!currentStep) {
    await completeFriendScenario(db, fs.id);
    return false;
  }

  // Check step condition before sending
  if (currentStep.condition_type) {
    const conditionMet = await evaluateCondition(db, fs.friend_id, currentStep);
    if (!conditionMet) {
      if (currentStep.next_step_on_false !== null && currentStep.next_step_on_false !== undefined) {
        const jumpStep = steps.find((s) => s.step_order === currentStep.next_step_on_false);
        if (jumpStep) {
          const jitteredDate = jitterDeliveryTime(nextDeliveryFor(jumpStep));
          // Advance to just before the jump target so the next tick's
          // `find(step_order > current_step_order)` selects jumpStep itself.
          // Passing currentStep.step_order here (pre-fix) delivered the
          // sequentially-next step and silently ignored next_step_on_false.
          await advanceFriendScenario(db, fs.id, jumpStep.step_order - 1, jitteredDate.toISOString().slice(0, -1) + '+09:00');
          return false;
        }
      }
      const nextIndex = steps.indexOf(currentStep) + 1;
      if (nextIndex < steps.length) {
        const nextStep = steps[nextIndex];
        const jitteredDate = jitterDeliveryTime(nextDeliveryFor(nextStep));
        await advanceFriendScenario(db, fs.id, currentStep.step_order, jitteredDate.toISOString().slice(0, -1) + '+09:00');
      } else {
        await completeFriendScenario(db, fs.id);
      }
      return false;
    }
  }

  // Resolve template_id → templates table (参照型). template_id 未設定なら step 値そのまま。
  const resolved = await resolveStepContent(db, currentStep);

  // Expand template variables ({{name}}, {{uid}}, {{auth_url:CHANNEL_ID}}, {{metadata.KEY}}, etc.)
  const resolvedMeta = await resolveMetadata(db, { user_id: (friend as unknown as Record<string, string | null>).user_id, metadata: (friend as unknown as Record<string, string | null>).metadata });
  const friendWithMeta = { ...friend, metadata: resolvedMeta } as Parameters<typeof expandVariables>[1];
  // {{form_url:ID}} の展開には liffId が要る。実際に配信するアカウントのものを使う
  // （別アカウントの liffId で組み立てると、その友だちが開けない URL になる）。
  //
  // 本文に含まれていないときは引かない — 全配信に DB 参照を1回足さないため。
  // 失敗しても配信は止めない（liffId 無しなら {{form_url:}} を置換しないだけ）。
  let liffIdForExpand: string | null = null;
  if (resolved.messageContent.includes('{{form_url:')) {
    try {
      const acctId = scenarioRow.line_account_id ?? friend.line_account_id ?? null;
      liffIdForExpand = acctId
        ? (await getLineAccountById(db, acctId))?.liff_id ?? null
        : (await resolveDefaultLineAccount(db))?.liff_id ?? null;
    } catch {
      liffIdForExpand = null;
    }
  }
  const expandedContent = expandVariables(
    resolved.messageContent,
    friendWithMeta,
    workerUrl,
    resolved.messageType,
    liffIdForExpand,
  );
  // Auto-wrap URLs with tracking links + bake f=<friendId> into /t links —
  // shared pipeline with the instant first-step push (immediate-first-step.ts).
  // リンクの所有アカウントは実際に配信するアカウント (= friend の account) に合わせる
  const { decorateForFriendPush } = await import('./auto-track.js');
  const tracked = await decorateForFriendPush(db, resolved.messageType, expandedContent, workerUrl, {
    lineAccountId: deliveryAccountId,
    friendId: friend.id,
  });
  const messages = buildMessages(tracked.messageType, tracked.content, buildMessage);
  // Resolve the correct LINE client for this friend's account
  let deliveryClient = lineClient;
  if (deliveryAccountId) {
    const { getLineAccountById } = await import('@line-crm/db');
    const account = await getLineAccountById(db, deliveryAccountId);
    if (!account) {
      await pauseFriendScenarioDelivery(db, fs.id);
      console.warn(
        `[step-delivery] paused enrollment=${fs.id}: missing LINE account=${deliveryAccountId}`,
      );
      return false;
    }
    const { LineClient: LC } = await import('@line-crm/line-sdk');
    deliveryClient = new LC(account.channel_access_token);
  }
  // A failed read deliberately keeps the claim: the 5-minute recovery sweep is
  // the retry backoff, so failing rows cannot fill every tick's attempt budget.
  if (!(await isScenarioDeliveryCurrent(db, fs.scenario_id, claim))) {
    // Campaign pause must retain this step for resume. Deleted/paused,
    // already-advanced or re-claimed enrollments are left alone.
    await releaseFriendScenarioClaim(db, claim);
    return false;
  }
  await deliveryClient.pushMessage(friend.line_user_id, messages);

  // Log what we actually pushed: variables expanded, URLs auto-tracked, AND
  // any cleanEmptyNodes() mutation or parse-failure text fallback applied by
  // buildMessage(). Use scenario_step_id to recover the original template.
  const logId = crypto.randomUUID();
  const logPayload = messagesToLogPayload(messages, messageToLogPayload);
  await db
    .prepare(
      `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, source, template_id_at_send, line_account_id, created_at)
       VALUES (?, ?, 'outgoing', ?, ?, NULL, ?, 'scenario', ?, ?, ?)`,
    )
    .bind(logId, friend.id, logPayload.messageType, logPayload.content, currentStep.id, resolved.templateIdAtSend, deliveryAccountId, jstNow())
    .run();

  // Determine next step (find the step after currentStep in the sorted list)
  const currentIndex = steps.indexOf(currentStep);
  const nextStep = currentIndex + 1 < steps.length ? steps[currentIndex + 1] : null;

  if (nextStep) {
    const jitteredDate = jitterDeliveryTime(nextDeliveryFor(nextStep));
    await advanceFriendScenario(db, fs.id, currentStep.step_order, jitteredDate.toISOString().slice(0, -1) + '+09:00');
  } else {
    // This was the last step
    await completeFriendScenario(db, fs.id);
  }

  // 到達タグ付与 (advance / complete の後 = 再送が起きてもタグ付与は影響しない順序)
  // 失敗してもログに残すだけで配信フローは止めない。
  // 新しくタグが付いたときだけ tag_change をイベントバスへ発火し、手動タグ付与
  // (routes/friends.ts) と同じく automation (switch_rich_menu 等)・スコアリング・
  // 外向き Webhook が到達タグでも動くようにする。すでに付いていた場合
  // (INSERT OR IGNORE が no-op) は何も変わっていないので発火しない
  // — friend-tag-attach.ts の自動付与経路と同じ規則。
  if (currentStep.on_reach_tag_id) {
    try {
      const added = await addTagToFriend(db, friend.id, currentStep.on_reach_tag_id);
      if (added) {
        // 友だちがまだどのアカウントにも割り当てられていないときは、実際に配信した
        // アカウントをイベントの所属にする (複数アカウント運用で automation の
        // アカウント絞り込み・LINE アクションの認証情報が決まらなくなるのを防ぐ)。
        // 割り当て済みならその友だち自身のアカウントが正。
        await fireEvent(
          db,
          'tag_change',
          { friendId: friend.id, eventData: { tagId: currentStep.on_reach_tag_id, action: 'add' } },
          undefined,
          friend.line_account_id ?? deliveryAccountId ?? undefined,
        );
      }
    } catch (err) {
      console.error(`[scenario] reach tag attach / tag_change failed step=${currentStep.id}:`, err);
    }
  }
  return true;
}

/** Supported scenario step condition_type values evaluated at delivery time. */
export const SUPPORTED_CONDITION_TYPES = [
  'tag_exists',
  'tag_not_exists',
  'metadata_equals',
  'metadata_not_equals',
] as const;
export type ConditionType = (typeof SUPPORTED_CONDITION_TYPES)[number];

export function isSupportedConditionType(value: unknown): value is ConditionType {
  return typeof value === 'string' && (SUPPORTED_CONDITION_TYPES as readonly string[]).includes(value);
}

/**
 * Evaluate a scenario step's condition_type/condition_value at delivery time.
 *
 * Semantics:
 *  - condition_type null/empty (no condition configured) → `true` (deliver normally).
 *  - condition_type set but condition_value missing/empty → `false` (skip + log).
 *    This is the same OSS issue #120 over-delivery pattern: a configured condition with
 *    no value would otherwise match every friend, e.g. tag_not_exists with empty value
 *    binds '' into the SQL and returns 0 rows → "tag absent" for everyone.
 *  - unknown condition_type or malformed condition_value JSON → `false` (skip + log).
 *  - condition_type + condition_value valid → actually evaluate.
 */
export async function evaluateCondition(
  db: D1Database,
  friendId: string,
  step: { condition_type: string | null; condition_value: string | null },
): Promise<boolean> {
  // No condition configured at all → deliver as usual.
  if (!step.condition_type) return true;

  if (!isSupportedConditionType(step.condition_type)) {
    console.error(
      `[scenario] unknown condition_type "${step.condition_type}" for friend=${friendId} — skipping step. ` +
        `Supported types: ${SUPPORTED_CONDITION_TYPES.join(', ')}`,
    );
    return false;
  }

  if (!step.condition_value) {
    console.error(
      `[scenario] condition_type=${step.condition_type} is set but condition_value is empty for friend=${friendId} — skipping step`,
    );
    return false;
  }

  switch (step.condition_type) {
    case 'tag_exists': {
      const tag = await db
        .prepare(
          `SELECT 1 FROM friend_tags ft
           INNER JOIN friends tagged_friend ON tagged_friend.id = ft.friend_id
           WHERE ft.tag_id = ?
             AND (
               tagged_friend.id = ?
               OR tagged_friend.user_id = (
                 SELECT user_id FROM friends WHERE id = ? AND user_id IS NOT NULL
               )
             )
           LIMIT 1`,
        )
        .bind(step.condition_value, friendId, friendId)
        .first();
      return !!tag;
    }
    case 'tag_not_exists': {
      const tag = await db
        .prepare(
          `SELECT 1 FROM friend_tags ft
           INNER JOIN friends tagged_friend ON tagged_friend.id = ft.friend_id
           WHERE ft.tag_id = ?
             AND (
               tagged_friend.id = ?
               OR tagged_friend.user_id = (
                 SELECT user_id FROM friends WHERE id = ? AND user_id IS NOT NULL
               )
             )
           LIMIT 1`,
        )
        .bind(step.condition_value, friendId, friendId)
        .first();
      return !tag;
    }
    case 'metadata_equals':
    case 'metadata_not_equals': {
      let raw: unknown;
      try {
        raw = JSON.parse(step.condition_value);
      } catch {
        console.error(
          `[scenario] malformed condition_value JSON for friend=${friendId} type=${step.condition_type} — skipping step`,
        );
        return false;
      }
      if (
        !raw ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        typeof (raw as { key?: unknown }).key !== 'string' ||
        !('value' in (raw as Record<string, unknown>))
      ) {
        // 既存行や直接 INSERT された行で {"key":"x"} のように value が欠落しているケースは
        // friend.metadata[x] === undefined と比較されて「key 不在の全友だち」に一致する
        // (= 同じ OSS issue #120 の over-delivery を再現する) ので明示的にスキップする。
        console.error(
          `[scenario] condition_value missing key/value for friend=${friendId} type=${step.condition_type} — skipping step`,
        );
        return false;
      }
      const parsed = raw as { key: string; value: unknown };
      const friend = await db
        .prepare('SELECT user_id, metadata FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ user_id: string | null; metadata: string | null }>();
      const metadata = await resolveMetadata(db, {
        user_id: friend?.user_id ?? null,
        metadata: friend?.metadata ?? null,
      });
      const actual = metadata[parsed.key];
      return step.condition_type === 'metadata_equals'
        ? actual === parsed.value
        : actual !== parsed.value;
    }
  }
}


/** Remove empty text nodes and boxes with empty text from Flex JSON */
function cleanEmptyNodes(obj: unknown): void {
  if (!obj || typeof obj !== 'object') return;
  const node = obj as Record<string, unknown>;
  for (const key of ['header', 'body', 'footer']) {
    if (node[key]) cleanEmptyNodes(node[key]);
  }
  if (Array.isArray(node.contents)) {
    // First clean children recursively
    for (const c of node.contents as unknown[]) cleanEmptyNodes(c);
    // Then filter out empty nodes
    node.contents = (node.contents as unknown[]).filter((c) => {
      if (!c || typeof c !== 'object') return true;
      const child = c as Record<string, unknown>;
      // Remove empty text nodes
      if (child.type === 'text') {
        const text = child.text;
        return typeof text === 'string' && text.trim().length > 0;
      }
      // Remove box nodes where any text child is empty (metadata rows with no value)
      if (child.type === 'box' && Array.isArray(child.contents)) {
        const texts = (child.contents as Array<Record<string, unknown>>).filter(t => t.type === 'text');
        if (texts.length >= 2) {
          // horizontal box with label + value — remove if value is empty
          const hasEmptyText = texts.some(t => typeof t.text === 'string' && t.text.trim() === '');
          if (hasEmptyText) return false;
        }
      }
      return true;
    });
  }
}

/**
 * Derive (messageType, content) from a built `Message` object so that what
 * lands in messages_log mirrors what was actually pushed to LINE — including
 * cleanEmptyNodes() mutations and any parse-failure text fallback inside
 * buildMessage(). Use this whenever you log a message you just pushed.
 */
export function messageToLogPayload(message: Message): { messageType: string; content: string } {
  if (message.type === 'text') return { messageType: 'text', content: message.text };
  if (message.type === 'flex') return { messageType: 'flex', content: JSON.stringify(message.contents) };
  if (message.type === 'image') {
    return {
      messageType: 'image',
      content: JSON.stringify({
        originalContentUrl: message.originalContentUrl,
        previewImageUrl: message.previewImageUrl,
      }),
    };
  }
  return { messageType: message.type, content: JSON.stringify(message) };
}

export function buildMessage(messageType: string, messageContent: string, altText?: string): Message {
  if (messageType === 'text') {
    return { type: 'text', text: messageContent };
  }

  if (messageType === 'image') {
    // messageContent is expected to be JSON: { originalContentUrl, previewImageUrl }
    try {
      const parsed = JSON.parse(messageContent) as {
        originalContentUrl: string;
        previewImageUrl: string;
      };
      return {
        type: 'image',
        originalContentUrl: parsed.originalContentUrl,
        previewImageUrl: parsed.previewImageUrl,
      };
    } catch {
      // Fallback: treat as text if parsing fails
      return { type: 'text', text: messageContent };
    }
  }

  if (messageType === 'flex') {
    try {
      const contents = JSON.parse(messageContent);
      // Remove empty text nodes (from {{#if_ref}} conditional blocks)
      cleanEmptyNodes(contents);
      // Extract first text element for altText (shown in notifications)
      return { type: 'flex', altText: altText || extractFlexAltText(contents), contents };
    } catch {
      return { type: 'text', text: messageContent };
    }
  }

  // Fallback
  return { type: 'text', text: messageContent };
}
