import { createAuthorizedRouter } from '../middleware/authorized-router.js';
import { validateMessageContent } from '@line-crm/shared';
import { Hono } from 'hono';
import {
  getScenarios,
  getScenarioById,
  createScenario,
  updateScenario,
  deleteScenario,
  createScenarioStep,
  updateScenarioStep,
  deleteScenarioStep,
  enrollFriendInScenario,
  scenarioAllowedForFriendAccount,
  getFriendById,
  computeNextDeliveryAt,
} from '@line-crm/db';
import { computeScenarioStats } from '../services/scenario-stats.js';
import { SUPPORTED_CONDITION_TYPES, isSupportedConditionType } from '../services/step-delivery.js';
import { resolveStepContent } from '@line-crm/db';
import type {
  Scenario as DbScenario,
  ScenarioWithStepCount as DbScenarioWithStepCount,
  ScenarioStep as DbScenarioStep,
  FriendScenario as DbFriendScenario,
  ScenarioTriggerType,
  MessageType,
  DeliveryMode,
} from '@line-crm/db';
import type { Env } from '../index.js';

const scenarios = createAuthorizedRouter<Env>();

/** Convert D1 snake_case Scenario row to shared camelCase shape */
function serializeScenario(row: DbScenario) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    triggerType: row.trigger_type,
    triggerTagId: row.trigger_tag_id,
    // null = global scenario (fires for every account); UUID = bound to that line_account_id.
    // Surfacing this lets the dashboard distinguish "全アカ共通" from orphan scenarios whose
    // owner account was deleted.
    lineAccountId: (row as { line_account_id?: string | null }).line_account_id ?? null,
    isActive: Boolean(row.is_active),
    deliveryMode: (row.delivery_mode ?? 'relative') as DeliveryMode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Convert D1 snake_case ScenarioStep row to shared camelCase shape */
function serializeStep(row: DbScenarioStep) {
  return {
    id: row.id,
    scenarioId: row.scenario_id,
    stepOrder: row.step_order,
    delayMinutes: row.delay_minutes,
    offsetDays: row.offset_days ?? null,
    offsetMinutes: row.offset_minutes ?? null,
    deliveryTime: row.delivery_time ?? null,
    messageType: row.message_type,
    messageContent: row.message_content,
    conditionType: row.condition_type ?? null,
    conditionValue: row.condition_value ?? null,
    nextStepOnFalse: row.next_step_on_false ?? null,
    templateId: row.template_id ?? null,
    onReachTagId: row.on_reach_tag_id ?? null,
    createdAt: row.created_at,
  };
}

const VALID_DELIVERY_MODES: readonly DeliveryMode[] = ['relative', 'elapsed', 'absolute_time'];
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Validate scenario step condition_type / condition_value pair.
 * Rejects unknown condition_type values up-front (write-time) so users get an
 * actionable error instead of the silent over-delivery seen in OSS issue #120.
 */
function validateStepCondition(
  conditionType: unknown,
  conditionValue: unknown,
): { ok: true } | { ok: false; error: string } {
  if (conditionType == null || conditionType === '') return { ok: true };
  if (!isSupportedConditionType(conditionType)) {
    return {
      ok: false,
      error: `Unsupported conditionType "${String(conditionType)}" (supported: ${SUPPORTED_CONDITION_TYPES.join(', ')})`,
    };
  }
  // conditionType が「あり」のとき conditionValue は必ず非空文字列。
  // body の TS 型は実行時には強制されないので、明示的に runtime check しないと
  // 数値・オブジェクトが SQL バインドに乗って 0件マッチ → tag_not_exists が全友だちに当たる、
  // のような OSS issue #120 と同じ over-delivery を再現してしまう。
  if (typeof conditionValue !== 'string' || conditionValue === '') {
    return { ok: false, error: 'conditionValue must be a non-empty string when conditionType is set' };
  }
  if (conditionType === 'metadata_equals' || conditionType === 'metadata_not_equals') {
    try {
      const parsed = JSON.parse(conditionValue) as unknown;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        typeof (parsed as { key?: unknown }).key !== 'string' ||
        !('value' in (parsed as Record<string, unknown>))
      ) {
        return { ok: false, error: 'conditionValue for metadata_* must be JSON {"key": "...", "value": ...}' };
      }
    } catch {
      return { ok: false, error: 'conditionValue for metadata_* must be valid JSON' };
    }
  }
  return { ok: true };
}

interface StepScheduleBody {
  delayMinutes?: number;
  offsetDays?: number;
  offsetMinutes?: number;
  deliveryTime?: string;
}

/** delivery_mode に応じてスケジュールフィールドを検証する。 */
function validateStepSchedule(
  mode: DeliveryMode,
  body: StepScheduleBody,
): { ok: true } | { ok: false; error: string } {
  if (mode === 'relative') {
    if (body.offsetDays != null || body.offsetMinutes != null || body.deliveryTime != null) {
      return { ok: false, error: 'relative mode: only delayMinutes is allowed' };
    }
    if (typeof body.delayMinutes !== 'number' || body.delayMinutes < 0) {
      return { ok: false, error: 'relative mode: delayMinutes (>=0) is required' };
    }
    return { ok: true };
  }
  if (mode === 'elapsed') {
    if (body.delayMinutes != null || body.deliveryTime != null) {
      return { ok: false, error: 'elapsed mode: only offsetDays + offsetMinutes are allowed' };
    }
    if (typeof body.offsetDays !== 'number' || body.offsetDays < 0) {
      return { ok: false, error: 'elapsed mode: offsetDays (>=0) is required' };
    }
    if (typeof body.offsetMinutes !== 'number' || body.offsetMinutes < 0 || body.offsetMinutes >= 1440) {
      return { ok: false, error: 'elapsed mode: offsetMinutes (0..1439) is required' };
    }
    return { ok: true };
  }
  // absolute_time
  if (body.delayMinutes != null || body.offsetMinutes != null) {
    return { ok: false, error: 'absolute_time mode: only offsetDays + deliveryTime are allowed' };
  }
  if (typeof body.offsetDays !== 'number' || body.offsetDays < 0) {
    return { ok: false, error: 'absolute_time mode: offsetDays (>=0) is required' };
  }
  if (typeof body.deliveryTime !== 'string' || !HHMM_RE.test(body.deliveryTime)) {
    return { ok: false, error: 'absolute_time mode: deliveryTime must match HH:MM' };
  }
  return { ok: true };
}

/** Convert D1 snake_case FriendScenario row to shared camelCase shape */
function serializeFriendScenario(row: DbFriendScenario) {
  return {
    id: row.id,
    friendId: row.friend_id,
    scenarioId: row.scenario_id,
    currentStepOrder: row.current_step_order,
    status: row.status,
    startedAt: row.started_at,
    nextDeliveryAt: row.next_delivery_at,
    updatedAt: row.updated_at,
  };
}

// GET /api/scenarios - list all
scenarios.get('/api/scenarios', async (c) => {
  try {
    const lineAccountId = c.req.query('lineAccountId');
    let items: DbScenarioWithStepCount[];
    if (lineAccountId) {
      // NULL line_account_id = global scenario (webhook.ts:211 / liff.ts:878 fire it for every
      // account). Include both account-bound and global rows so the list mirrors the engine.
      const result = await c.env.DB
        .prepare(
          `SELECT s.*, COUNT(ss.id) as step_count
           FROM scenarios s
           LEFT JOIN scenario_steps ss ON s.id = ss.scenario_id
           WHERE s.line_account_id IS NULL OR s.line_account_id = ?
           GROUP BY s.id
           ORDER BY s.created_at DESC`,
        )
        .bind(lineAccountId)
        .all<DbScenarioWithStepCount>();
      items = result.results;
    } else {
      items = await getScenarios(c.env.DB);
    }
    return c.json({
      success: true,
      data: items.map((row) => ({
        ...serializeScenario(row),
        stepCount: row.step_count,
      })),
    });
  } catch (err) {
    console.error('GET /api/scenarios error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/scenarios/:id - get with steps
scenarios.get('/api/scenarios/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const scenario = await getScenarioById(c.env.DB, id);

    if (!scenario) {
      return c.json({ success: false, error: 'Scenario not found' }, 404);
    }

    return c.json({
      success: true,
      data: {
        ...serializeScenario(scenario),
        steps: scenario.steps.map(serializeStep),
      },
    });
  } catch (err) {
    console.error('GET /api/scenarios/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/scenarios - create
scenarios.post('/api/scenarios', async (c) => {
  try {
    const body = await c.req.json<{
      name: string;
      description?: string | null;
      triggerType: ScenarioTriggerType;
      triggerTagId?: string | null;
      isActive?: boolean;
      lineAccountId?: string | null;
      deliveryMode?: string;
    }>();

    if (!body.name || !body.triggerType) {
      return c.json({ success: false, error: 'name and triggerType are required' }, 400);
    }

    const deliveryMode = body.deliveryMode ?? 'relative';
    if (!VALID_DELIVERY_MODES.includes(deliveryMode as DeliveryMode)) {
      return c.json({ success: false, error: 'invalid deliveryMode' }, 400);
    }

    let scenario = await createScenario(c.env.DB, {
      name: body.name,
      description: body.description ?? null,
      triggerType: body.triggerType,
      triggerTagId: body.triggerTagId ?? null,
      deliveryMode: deliveryMode as DeliveryMode,
    });

    // Save line_account_id if provided
    if (body.lineAccountId) {
      await c.env.DB.prepare(`UPDATE scenarios SET line_account_id = ? WHERE id = ?`)
        .bind(body.lineAccountId, scenario.id).run();
    }

    // createScenario() always sets is_active=1; override if the caller requested inactive
    if (body.isActive === false) {
      const updated = await updateScenario(c.env.DB, scenario.id, { is_active: 0 });
      if (updated) scenario = updated;
    }

    return c.json({ success: true, data: serializeScenario(scenario) }, 201);
  } catch (err) {
    console.error('POST /api/scenarios error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PUT /api/scenarios/:id - update (accepts camelCase fields from clients)
scenarios.put('/api/scenarios/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const body = await c.req.json<{
      name?: string;
      description?: string | null;
      triggerType?: ScenarioTriggerType;
      triggerTagId?: string | null;
      isActive?: boolean;
      deliveryMode?: DeliveryMode;
    }>();

    if (body.deliveryMode !== undefined) {
      return c.json({ success: false, error: 'deliveryMode cannot be changed after creation' }, 400);
    }

    const updated = await updateScenario(c.env.DB, id, {
      name: body.name,
      description: body.description,
      trigger_type: body.triggerType,
      trigger_tag_id: body.triggerTagId,
      is_active: body.isActive !== undefined ? (body.isActive ? 1 : 0) : undefined,
    });

    if (!updated) {
      return c.json({ success: false, error: 'Scenario not found' }, 404);
    }

    return c.json({ success: true, data: serializeScenario(updated) });
  } catch (err) {
    console.error('PUT /api/scenarios/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// DELETE /api/scenarios/:id - delete
scenarios.delete('/api/scenarios/:id', async (c) => {
  try {
    const id = c.req.param('id');
    await deleteScenario(c.env.DB, id);
    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('DELETE /api/scenarios/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/scenarios/:id/steps - add step
scenarios.post('/api/scenarios/:id/steps', async (c) => {
  try {
    const scenarioId = c.req.param('id');
    const body = await c.req.json<{
      stepOrder: number;
      delayMinutes?: number;
      offsetDays?: number;
      offsetMinutes?: number;
      deliveryTime?: string;
      messageType: MessageType;
      messageContent: string;
      conditionType?: string | null;
      conditionValue?: string | null;
      nextStepOnFalse?: number | null;
      templateId?: string | null;
      onReachTagId?: string | null;
    }>();

    if (body.stepOrder === undefined || !body.messageType || !body.messageContent) {
      return c.json(
        { success: false, error: 'stepOrder, messageType, and messageContent are required' },
        400,
      );
    }

    if (!body.templateId) {
      const contentError = validateMessageContent(body.messageType, body.messageContent);
      if (contentError) return c.json({ success: false, error: contentError }, 400);
    }

    const scenarioRow = await c.env.DB
      .prepare(`SELECT delivery_mode FROM scenarios WHERE id = ?`)
      .bind(scenarioId)
      .first<{ delivery_mode: DeliveryMode }>();
    if (!scenarioRow) {
      return c.json({ success: false, error: 'Scenario not found' }, 404);
    }

    const v = validateStepSchedule(scenarioRow.delivery_mode, body);
    if (!v.ok) return c.json({ success: false, error: v.error }, 400);

    const cv = validateStepCondition(body.conditionType, body.conditionValue);
    if (!cv.ok) return c.json({ success: false, error: cv.error }, 400);

    // templateId / onReachTagId 参照整合性チェック
    if (body.templateId != null) {
      const tpl = await c.env.DB
        .prepare(`SELECT id FROM templates WHERE id = ?`)
        .bind(body.templateId)
        .first<{ id: string }>();
      if (!tpl) return c.json({ success: false, error: 'templateId not found' }, 400);
    }
    if (body.onReachTagId != null) {
      const tag = await c.env.DB
        .prepare(`SELECT id FROM tags WHERE id = ?`)
        .bind(body.onReachTagId)
        .first<{ id: string }>();
      if (!tag) return c.json({ success: false, error: 'onReachTagId not found' }, 400);
    }

    const step = await createScenarioStep(c.env.DB, {
      scenarioId,
      stepOrder: body.stepOrder,
      delayMinutes: body.delayMinutes ?? 0,
      messageType: body.messageType,
      messageContent: body.messageContent,
      conditionType: body.conditionType ?? null,
      conditionValue: body.conditionValue ?? null,
      nextStepOnFalse: body.nextStepOnFalse ?? null,
      offsetDays: body.offsetDays ?? null,
      offsetMinutes: body.offsetMinutes ?? null,
      deliveryTime: body.deliveryTime ?? null,
      templateId: body.templateId ?? null,
      onReachTagId: body.onReachTagId ?? null,
    });

    return c.json({ success: true, data: serializeStep(step) }, 201);
  } catch (err) {
    console.error('POST /api/scenarios/:id/steps error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PUT /api/scenarios/:id/steps/:stepId - update step (accepts camelCase)
scenarios.put('/api/scenarios/:id/steps/:stepId', async (c) => {
  try {
    const scenarioId = c.req.param('id');
    const stepId = c.req.param('stepId');
    const body = await c.req.json<{
      stepOrder?: number;
      delayMinutes?: number;
      offsetDays?: number;
      offsetMinutes?: number;
      deliveryTime?: string;
      messageType?: MessageType;
      messageContent?: string;
      conditionType?: string | null;
      conditionValue?: string | null;
      nextStepOnFalse?: number | null;
      templateId?: string | null;
      onReachTagId?: string | null;
    }>();

    // conditionType / conditionValue の partial-update 検証（OSS issue #120 回帰防止）。
    // どちらかが touched なときだけ走らせる。effective 値は、body に来た値を優先しつつ
    // 既存行で穴埋めして組み立て、validateStepCondition で pair を検証する。
    // これにより「type だけ flipping、value は既存」のような partial 更新を壊さずに、
    // 未知 type や JSON 異形を確実に弾ける。
    if (body.conditionType !== undefined || body.conditionValue !== undefined) {
      const existingCond = await c.env.DB
        .prepare(`SELECT condition_type, condition_value FROM scenario_steps WHERE id = ? AND scenario_id = ?`)
        .bind(stepId, scenarioId)
        .first<{ condition_type: string | null; condition_value: string | null }>();
      if (!existingCond) {
        return c.json({ success: false, error: 'Step not found' }, 404);
      }
      const effectiveType = body.conditionType !== undefined ? body.conditionType : existingCond.condition_type;
      const effectiveValue = body.conditionValue !== undefined ? body.conditionValue : existingCond.condition_value;
      const cv = validateStepCondition(effectiveType, effectiveValue);
      if (!cv.ok) return c.json({ success: false, error: cv.error }, 400);
    }

    // templateId / onReachTagId 参照整合性チェック (null は解除を意図、bypass)
    // templateId が指定された場合は内容も取得して snapshot 更新に使う。
    let templateSnapshot: { message_type: string; message_content: string } | null = null;
    if (body.templateId !== undefined && body.templateId !== null) {
      const tpl = await c.env.DB
        .prepare(`SELECT id, message_type, message_content FROM templates WHERE id = ?`)
        .bind(body.templateId)
        .first<{ id: string; message_type: string; message_content: string }>();
      if (!tpl) return c.json({ success: false, error: 'templateId not found' }, 400);
      templateSnapshot = { message_type: tpl.message_type, message_content: tpl.message_content };
    }
    if (body.onReachTagId !== undefined && body.onReachTagId !== null) {
      const tag = await c.env.DB
        .prepare(`SELECT id FROM tags WHERE id = ?`)
        .bind(body.onReachTagId)
        .first<{ id: string }>();
      if (!tag) return c.json({ success: false, error: 'onReachTagId not found' }, 400);
    }

    // スケジュールフィールドが1つでも指定されている場合は、既存値を DB から読んで
    // partial body と merge してから validateStepSchedule に渡す。
    // (1 フィールドだけ更新するケース、例: elapsed step の offsetMinutes だけ変更、
    //  absolute_time step の deliveryTime だけ変更 を許可するため)
    const scheduleTouched =
      body.delayMinutes != null ||
      body.offsetDays != null ||
      body.offsetMinutes != null ||
      body.deliveryTime != null;
    if (scheduleTouched) {
      const scenarioRow = await c.env.DB
        .prepare(`SELECT delivery_mode FROM scenarios WHERE id = ?`)
        .bind(scenarioId)
        .first<{ delivery_mode: DeliveryMode }>();
      if (!scenarioRow) {
        return c.json({ success: false, error: 'Scenario not found' }, 404);
      }
      const existingStep = await c.env.DB
        .prepare(
          `SELECT delay_minutes, offset_days, offset_minutes, delivery_time
           FROM scenario_steps WHERE id = ? AND scenario_id = ?`,
        )
        .bind(stepId, scenarioId)
        .first<{
          delay_minutes: number;
          offset_days: number | null;
          offset_minutes: number | null;
          delivery_time: string | null;
        }>();
      if (!existingStep) {
        return c.json({ success: false, error: 'Step not found' }, 404);
      }
      // mode mismatch (relative scenario に offsetDays を投げる等) は body の生値で検出する。
      // 一方、対応 mode のフィールドが片方だけ送られた場合 (例: absolute_time で deliveryTime のみ)
      // は既存値で穴埋めする。
      const scheduleForValidation: {
        delayMinutes?: number;
        offsetDays?: number;
        offsetMinutes?: number;
        deliveryTime?: string;
      } = {
        delayMinutes: body.delayMinutes,
        offsetDays: body.offsetDays,
        offsetMinutes: body.offsetMinutes,
        deliveryTime: body.deliveryTime,
      };
      if (scenarioRow.delivery_mode === 'relative') {
        if (scheduleForValidation.delayMinutes === undefined) {
          scheduleForValidation.delayMinutes = existingStep.delay_minutes;
        }
      } else if (scenarioRow.delivery_mode === 'elapsed') {
        if (scheduleForValidation.offsetDays === undefined && existingStep.offset_days != null) {
          scheduleForValidation.offsetDays = existingStep.offset_days;
        }
        if (scheduleForValidation.offsetMinutes === undefined && existingStep.offset_minutes != null) {
          scheduleForValidation.offsetMinutes = existingStep.offset_minutes;
        }
      } else {
        // absolute_time
        if (scheduleForValidation.offsetDays === undefined && existingStep.offset_days != null) {
          scheduleForValidation.offsetDays = existingStep.offset_days;
        }
        if (scheduleForValidation.deliveryTime === undefined && existingStep.delivery_time != null) {
          scheduleForValidation.deliveryTime = existingStep.delivery_time;
        }
      }
      const v = validateStepSchedule(scenarioRow.delivery_mode, scheduleForValidation);
      if (!v.ok) return c.json({ success: false, error: v.error }, 400);
    }

    // templateId が指定された場合は snapshot (message_type/message_content) も
    // 同時に更新する。templates テーブルから取った値を優先することで、stale な
    // body 内容 (UI の templates state が古い等) が保存されるのを防ぐ。
    // templateId が指定されていない場合は body の値をそのまま使う (直接入力モード)。
    const effectiveMessageType = templateSnapshot
      ? ((templateSnapshot.message_type === 'carousel' ? 'flex' : templateSnapshot.message_type) as MessageType)
      : body.messageType;
    const effectiveMessageContent = templateSnapshot
      ? templateSnapshot.message_content
      : body.messageContent;

    if (effectiveMessageType !== undefined || effectiveMessageContent !== undefined) {
      const previous = await c.env.DB.prepare('SELECT message_type, message_content FROM scenario_steps WHERE id = ? AND scenario_id = ?').bind(stepId, scenarioId).first<{ message_type: string; message_content: string }>();
      if (!previous) return c.json({ success: false, error: 'Step not found' }, 404);
      const contentError = validateMessageContent(effectiveMessageType ?? previous.message_type, effectiveMessageContent ?? previous.message_content);
      if (contentError) return c.json({ success: false, error: contentError }, 400);
    }

    const updated = await updateScenarioStep(c.env.DB, stepId, {
      step_order: body.stepOrder,
      delay_minutes: body.delayMinutes,
      message_type: effectiveMessageType,
      message_content: effectiveMessageContent,
      condition_type: body.conditionType,
      condition_value: body.conditionValue,
      next_step_on_false: body.nextStepOnFalse,
      offset_days: body.offsetDays,
      offset_minutes: body.offsetMinutes,
      delivery_time: body.deliveryTime,
      template_id: body.templateId,
      on_reach_tag_id: body.onReachTagId,
    });

    if (!updated) {
      return c.json({ success: false, error: 'Step not found' }, 404);
    }

    return c.json({ success: true, data: serializeStep(updated) });
  } catch (err) {
    console.error('PUT /api/scenarios/:id/steps/:stepId error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// DELETE /api/scenarios/:id/steps/:stepId - delete step
scenarios.delete('/api/scenarios/:id/steps/:stepId', async (c) => {
  try {
    const stepId = c.req.param('stepId');
    await deleteScenarioStep(c.env.DB, stepId);
    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('DELETE /api/scenarios/:id/steps/:stepId error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/scenarios/:id/steps/reorder - bulk update step_order
scenarios.post('/api/scenarios/:id/steps/reorder', async (c) => {
  try {
    const scenarioId = c.req.param('id');
    const body = await c.req.json<{ orders: { stepId: string; stepOrder: number }[] }>();

    if (!Array.isArray(body.orders) || body.orders.length === 0) {
      return c.json({ success: false, error: 'orders must be a non-empty array' }, 400);
    }
    for (const o of body.orders) {
      if (typeof o.stepId !== 'string' || typeof o.stepOrder !== 'number' || o.stepOrder < 1) {
        return c.json({ success: false, error: 'invalid orders entry' }, 400);
      }
    }

    // 既存ステップの step_order と next_step_on_false を取得して、
    // 旧 step_order → 新 step_order のマップを構築する。
    // 既存の branching (next_step_on_false) を保つには、移動する step の旧→新 step_order マップで
    // 各 step の next_step_on_false 値を書き換える必要がある。
    const existing = await c.env.DB
      .prepare(`SELECT id, step_order FROM scenario_steps WHERE scenario_id = ?`)
      .bind(scenarioId)
      .all<{ id: string; step_order: number }>();
    const oldOrderById = new Map(existing.results.map((r) => [r.id, r.step_order]));
    // moved set: stepId → newOrder
    const newOrderById = new Map(body.orders.map((o) => [o.stepId, o.stepOrder]));
    // old → new step_order map (only for moved steps)
    const oldToNew = new Map<number, number>();
    for (const [stepId, newOrder] of newOrderById) {
      const oldOrder = oldOrderById.get(stepId);
      if (oldOrder !== undefined && oldOrder !== newOrder) {
        oldToNew.set(oldOrder, newOrder);
      }
    }

    // UNIQUE(scenario_id, step_order) 衝突回避: 一旦負数空間に逃がしてから最終値に再代入する2フェーズ。
    const phase1 = body.orders.map((o, i) =>
      c.env.DB
        .prepare(`UPDATE scenario_steps SET step_order = ? WHERE id = ? AND scenario_id = ?`)
        .bind(-1 - i, o.stepId, scenarioId),
    );
    const phase2 = body.orders.map((o) =>
      c.env.DB
        .prepare(`UPDATE scenario_steps SET step_order = ? WHERE id = ? AND scenario_id = ?`)
        .bind(o.stepOrder, o.stepId, scenarioId),
    );
    // phase3: branching ターゲット (next_step_on_false) も同様に2フェーズで書き換える。
    // 入れ替え (A 旧2→新4, B 旧4→新2) のケースで一発 UPDATE すると後続が前の結果を上書きするため、
    // 一旦負数 sentinel に逃がしてから新値に書く。
    const oldToNewArr = Array.from(oldToNew.entries());
    const phase3a = oldToNewArr.map(([oldOrder], i) =>
      c.env.DB
        .prepare(
          `UPDATE scenario_steps SET next_step_on_false = ?
           WHERE scenario_id = ? AND next_step_on_false = ?`,
        )
        .bind(-1000 - i, scenarioId, oldOrder),
    );
    const phase3b = oldToNewArr.map(([, newOrder], i) =>
      c.env.DB
        .prepare(
          `UPDATE scenario_steps SET next_step_on_false = ?
           WHERE scenario_id = ? AND next_step_on_false = ?`,
        )
        .bind(newOrder, scenarioId, -1000 - i),
    );
    await c.env.DB.batch([...phase1, ...phase2, ...phase3a, ...phase3b]);

    return c.json({ success: true });
  } catch (err) {
    console.error('POST /api/scenarios/:id/steps/reorder error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/scenarios/:id/preview - timeline preview (deterministic, no jitter)
const WEEKDAY_JA = ['日', '月', '火', '水', '木', '金', '土'] as const;

scenarios.get('/api/scenarios/:id/preview', async (c) => {
  try {
    const scenarioId = c.req.param('id');
    const scenarioRow = await c.env.DB
      .prepare(`SELECT delivery_mode FROM scenarios WHERE id = ?`)
      .bind(scenarioId)
      .first<{ delivery_mode: DeliveryMode }>();
    if (!scenarioRow) return c.json({ success: false, error: 'Scenario not found' }, 404);

    const stepsResult = await c.env.DB
      .prepare(
        `SELECT id, step_order, delay_minutes, offset_days, offset_minutes, delivery_time,
                template_id, message_type, message_content
         FROM scenario_steps WHERE scenario_id = ? ORDER BY step_order ASC`,
      )
      .bind(scenarioId)
      .all<{
        id: string;
        step_order: number;
        delay_minutes: number;
        offset_days: number | null;
        offset_minutes: number | null;
        delivery_time: string | null;
        template_id: string | null;
        message_type: string;
        message_content: string;
      }>();
    const steps = stepsResult.results;

    // 配信時と同じ resolveStepContent を呼んで、template_id があれば templates から
    // 最新内容を取って preview に返す。これで配信と preview の表示が一致する。
    const resolvedSteps = await Promise.all(
      steps.map(async (step) => {
        const resolved = await resolveStepContent(c.env.DB, step);
        return { step, resolved };
      }),
    );

    // computeNextDeliveryAt は「JST clock-time を UTC として表現する Date」前提。
    // クエリの startParam は "+09:00" 付き ISO で本物の UTC instant として parse されるため、
    // +9h ずらして JST clock-time 表現に揃える。default の now も同様にずらして表現する。
    const startParam = c.req.query('startAt');
    const startAt = startParam
      ? new Date(new Date(startParam).getTime() + 9 * 60 * 60_000)
      : new Date(Date.now() + 9 * 60 * 60_000);

    // Day N はカレンダー日数差で算出。経過 24h 単位だと、enrolledAt 14:32 →
    // 翌日 09:00 (18.5h 後) が Day 0 と表示されてしまう (本来 Day 1)。
    // startAt と at は両方 JST clock-time として表現された Date なので、
    // 日付部分の差を計算すれば正しい Day N が出る。
    const startEpochDay = Math.floor(
      Date.UTC(startAt.getUTCFullYear(), startAt.getUTCMonth(), startAt.getUTCDate()) / 86_400_000,
    );
    let prev = startAt;
    const timeline = resolvedSteps.map(({ step, resolved }) => {
      const at = computeNextDeliveryAt(
        { delivery_mode: scenarioRow.delivery_mode },
        step,
        { enrolledAt: startAt, previousDeliveredAt: prev, now: startAt },
      );
      prev = at;
      const atEpochDay = Math.floor(
        Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) / 86_400_000,
      );
      const day = atEpochDay - startEpochDay;
      const hh = String(at.getHours()).padStart(2, '0');
      const mm = String(at.getMinutes()).padStart(2, '0');
      const wd = WEEKDAY_JA[at.getDay()];
      return {
        stepOrder: step.step_order,
        deliveryAt: at.toISOString().slice(0, -1) + '+09:00',
        deliveryAtLabel: `Day ${day} ${hh}:${mm} (${wd})`,
        messageType: resolved.messageType,
        messageContent: resolved.messageContent,
      };
    });

    return c.json({
      success: true,
      data: {
        startAt: startAt.toISOString().slice(0, -1) + '+09:00',
        steps: timeline,
      },
    });
  } catch (err) {
    console.error('GET /api/scenarios/:id/preview error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/scenarios/:id/stats - reach rate dashboard
scenarios.get('/api/scenarios/:id/stats', async (c) => {
  try {
    const scenarioId = c.req.param('id');
    const scenario = await c.env.DB
      .prepare(`SELECT id FROM scenarios WHERE id = ?`)
      .bind(scenarioId)
      .first<{ id: string }>();
    if (!scenario) {
      return c.json({ success: false, error: 'Scenario not found' }, 404);
    }
    const stats = await computeScenarioStats(c.env.DB, scenarioId);
    return c.json({ success: true, data: stats });
  } catch (err) {
    console.error('GET /api/scenarios/:id/stats error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/scenarios/:id/enrollments — 個票（今どこで、なぜ止まっているか）
//
// 「進行中1・到達0」のような状態のとき、**先が見えないと原因を特定できない**。
// 実際に、条件付きステップで配信が進まない事象の切り分けに人間のフィードバック
// 3往復とクライアント JS のリバースエンジニアリングが必要になった（2026-08-25 の実戦報告）。
//
// 書いた結果を読み取れる API を対で用意する、という方針の1本目。
// stats（集計）では「何人が進行中か」しか分からないが、ここでは1人ずつ
// 「現在ステップ・次の配信予定・今のステップに条件が付いているか」まで返す。
scenarios.get('/api/scenarios/:id/enrollments', async (c) => {
  try {
    const scenarioId = c.req.param('id');
    const scenario = await c.env.DB
      .prepare(`SELECT id FROM scenarios WHERE id = ?`)
      .bind(scenarioId)
      .first<{ id: string }>();
    if (!scenario) {
      return c.json({ success: false, error: 'Scenario not found' }, 404);
    }

    const status = (c.req.query('status') ?? '').trim();
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 500);

    // current_step_order は「最後に配信した step_order」で、次に配信するのは
    // それより大きい最小の step_order（step-delivery.ts の find と同じ基準）。
    // ここで LEFT JOIN しておくと「次に何が起きるはずか」がそのまま読める。
    const rows = await c.env.DB
      .prepare(
        `SELECT fs.id, fs.friend_id, fs.status, fs.current_step_order,
                fs.started_at, fs.next_delivery_at, fs.updated_at,
                f.display_name, f.line_user_id,
                ns.id AS next_step_id, ns.step_order AS next_step_order,
                ns.condition_type AS next_condition_type,
                ns.condition_value AS next_condition_value,
                ns.next_step_on_false AS next_step_on_false,
                ns.delay_minutes AS next_delay_minutes
           FROM friend_scenarios fs
           JOIN friends f ON f.id = fs.friend_id
           LEFT JOIN scenario_steps ns
                  ON ns.scenario_id = fs.scenario_id
                 AND ns.step_order = (
                       SELECT MIN(step_order) FROM scenario_steps
                        WHERE scenario_id = fs.scenario_id
                          AND step_order > fs.current_step_order)
          WHERE fs.scenario_id = ?
            AND (? = '' OR fs.status = ?)
          ORDER BY fs.updated_at DESC
          LIMIT ?`,
      )
      .bind(scenarioId, status, status, limit)
      .all<Record<string, unknown>>();

    const data = (rows.results ?? []).map((r) => {
      const nextStepOrder = r.next_step_order as number | null;
      const conditionType = r.next_condition_type as string | null;
      // なぜ今止まって見えるのかを、判定ではなく**事実**として返す。
      // 「条件が false だから待っている」と書くと、実際は順次進む実装
      // （step-delivery.ts の nextStepOnFalse null 分岐）と食い違って
      // 誤診を誘発するので、条件の有無と次回予定だけを素直に出す。
      const waiting =
        r.status === 'active' && nextStepOrder !== null
          ? conditionType
            ? `次のステップ(order=${nextStepOrder})に条件 ${conditionType} が設定されています`
            : `次のステップ(order=${nextStepOrder})の配信待ちです`
          : r.status === 'active' && nextStepOrder === null
            ? '次のステップがありません（このtickで完了扱いになります）'
            : null;
      return {
        id: r.id,
        friendId: r.friend_id,
        friendName: r.display_name,
        lineUserId: r.line_user_id,
        status: r.status,
        currentStepOrder: r.current_step_order,
        startedAt: r.started_at,
        nextDeliveryAt: r.next_delivery_at,
        updatedAt: r.updated_at,
        nextStep: nextStepOrder === null
          ? null
          : {
              id: r.next_step_id,
              stepOrder: nextStepOrder,
              delayMinutes: r.next_delay_minutes,
              conditionType,
              conditionValue: r.next_condition_value,
              // null = 条件 false のとき順次次のステップへ進む（分岐しない）
              nextStepOnFalse: r.next_step_on_false,
            },
        note: waiting,
      };
    });

    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/scenarios/:id/enrollments error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/scenarios/:id/enroll/:friendId - manually enroll friend
scenarios.post('/api/scenarios/:id/enroll/:friendId', async (c) => {
  try {
    const scenarioId = c.req.param('id');
    const friendId = c.req.param('friendId');
    const db = c.env.DB;

    // Verify both exist
    const [scenario, friend] = await Promise.all([
      getScenarioById(db, scenarioId),
      getFriendById(db, friendId),
    ]);

    if (!scenario) {
      return c.json({ success: false, error: 'Scenario not found' }, 404);
    }
    if (!friend) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }

    const enrollment = await enrollFriendInScenario(db, friendId, scenarioId);
    if (!enrollment) {
      // Checked only on failure, so a successful enroll reads ownership once.
      if (!(await scenarioAllowedForFriendAccount(db, friendId, scenario.line_account_id))) {
        return c.json({ success: false, error: 'Scenario belongs to a different LINE account' }, 409);
      }
      return c.json({ success: false, error: 'Already enrolled in this scenario' }, 409);
    }
    return c.json({ success: true, data: serializeFriendScenario(enrollment) }, 201);
  } catch (err) {
    console.error('POST /api/scenarios/:id/enroll/:friendId error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

export { scenarios };
