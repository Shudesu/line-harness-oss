import { describe, it, expect, vi } from 'vitest';
import { processStepDeliveries } from './step-delivery.js';
import { createStepDeliveryRetryKey } from './step-delivery-retry-key.js';
import type { LineClient } from '@line-crm/line-sdk';

vi.mock('./event-bus.js', () => ({
  fireEvent: vi.fn().mockResolvedValue(undefined),
}));

const UUID_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('createStepDeliveryRetryKey', () => {
  it('is stable for the same delivery and UUID-shaped', async () => {
    const a = await createStepDeliveryRetryKey('fs-1', 'step-1', null);
    expect(await createStepDeliveryRetryKey('fs-1', 'step-1', null)).toBe(a);
    expect(a).toMatch(UUID_V5);
  });

  it('changes with the enrollment, the step, and the previous delivery', async () => {
    const base = await createStepDeliveryRetryKey('fs-1', 'step-1', null);
    expect(await createStepDeliveryRetryKey('fs-2', 'step-1', null)).not.toBe(base);
    expect(await createStepDeliveryRetryKey('fs-1', 'step-2', null)).not.toBe(base);
    expect(await createStepDeliveryRetryKey('fs-1', 'step-1', 'log-1')).not.toBe(base);
  });
});

/**
 * OSS #533: LINE accepts the push but the response is a 5xx (or is lost).
 * The enrollment stays 'delivering', recoverStuckDeliveries() returns it to
 * 'active', and the next cron tick pushes the same step again.
 *
 * The fake D1 always returns the same due enrollment (the failed tick never
 * advanced it; recovery put it back to 'active') with the SAME
 * next_delivery_at, and keeps messages_log rows so the key sees real state.
 */
describe('processStepDeliveries — accepted push whose response failed (OSS #533)', () => {
  function dueEnrollmentDb(opts: { currentStepOrder?: number } = {}) {
    const loggedSteps: string[] = [];
    const step = (order: number) => ({
      id: `step-${order}`,
      scenario_id: 'sc1',
      step_order: order,
      message_type: 'text',
      message_content: `msg ${order}`,
      template_id: null,
      delay_minutes: 0,
      offset_days: null,
      offset_minutes: null,
      delivery_time: null,
      condition_type: null,
      condition_value: null,
      next_step_on_false: null,
      on_reach_tag_id: null,
    });
    const stepRows = [step(1), step(2)];
    const db = {
      prepare: (sql: string) => {
        let args: unknown[] = [];
        const stmt = {
          bind: (...a: unknown[]) => {
            args = a;
            return stmt;
          },
          first: async () => {
            if (sql.includes('SELECT id, created_at FROM messages_log')) {
              const n = loggedSteps.lastIndexOf(args[2] as string);
              return n < 0 ? null : { id: `log-${n}`, created_at: '2026-01-01T00:00:00.000+09:00' };
            }
            if (sql.includes('FROM friend_tags')) return null;
            if (sql.includes('FROM friends')) {
              return {
                id: 'f1',
                line_user_id: 'U1',
                display_name: 'Test',
                is_following: 1,
                user_id: null,
                metadata: null,
                line_account_id: null,
              };
            }
            if (sql.includes('FROM scenarios')) return { delivery_mode: 'relative', line_account_id: null };
            return null;
          },
          all: async () => {
            if (sql.includes('FROM friend_scenarios')) {
              return {
                results: [
                  {
                    id: 'fs1',
                    friend_id: 'f1',
                    scenario_id: 'sc1',
                    current_step_order: opts.currentStepOrder ?? 0,
                    status: 'active',
                    next_delivery_at: '2026-01-01T00:00:00+09:00',
                    started_at: '2026-01-01T00:00:00+09:00',
                  },
                ],
              };
            }
            if (sql.includes('FROM scenario_steps')) return { results: stepRows };
            return { results: [] };
          },
          run: async () => {
            if (sql.includes('INSERT INTO messages_log')) loggedSteps.push(args[4] as string);
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    } as unknown as D1Database;
    return { db, loggedSteps };
  }

  /**
   * Fake LINE push endpoint with Messaging API retry-key semantics: a request
   * whose X-Line-Retry-Key was already accepted is not delivered again (the
   * real LineClient maps that 409 to a success). The first request is
   * accepted, but its response is a 500.
   */
  function acceptThen500Line() {
    const delivered: string[] = [];
    const acceptedKeys = new Set<string>();
    let calls = 0;
    const push = vi.fn(async (to: string, _messages: unknown[], retryKey?: string) => {
      calls++;
      if (retryKey && acceptedKeys.has(retryKey)) return { retryAccepted: true };
      delivered.push(to);
      if (retryKey) acceptedKeys.add(retryKey);
      if (calls === 1) throw new Error('LINE API error: 500 Internal Server Error');
      return {};
    });
    return { client: { pushMessage: push } as unknown as LineClient, push, delivered };
  }

  async function tick(db: D1Database, client: LineClient) {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await processStepDeliveries(db, client);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  }

  it('delivers the step to the friend only once across the retry', async () => {
    const { db, loggedSteps } = dueEnrollmentDb();
    const line = acceptThen500Line();

    await tick(db, line.client); // accepted, response 500 → nothing logged
    await tick(db, line.client); // after stuck-delivery recovery

    expect(line.push).toHaveBeenCalledTimes(2);
    const [firstKey, secondKey] = line.push.mock.calls.map((c) => c[2]);
    expect(firstKey).toMatch(UUID_V5);
    expect(secondKey).toBe(firstKey);
    expect(firstKey).toBe(await createStepDeliveryRetryKey('fs1', 'step-1', null));
    expect(line.delivered).toEqual(['U1']);
    expect(loggedSteps).toEqual(['step-1']);
  });

  it('still delivers a legitimate revisit of a delivered step, even at the same next_delivery_at', async () => {
    // e.g. next_step_on_false jumping back in elapsed mode, where the
    // revisit can be scheduled at exactly the same time as the first visit.
    const { db } = dueEnrollmentDb();
    const line = acceptThen500Line();

    await tick(db, line.client); // accepted, response 500
    await tick(db, line.client); // retry → deduplicated by LINE, logged
    await tick(db, line.client); // revisit of the same step

    const keys = line.push.mock.calls.map((c) => c[2]);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(line.delivered).toEqual(['U1', 'U1']);
  });

  it('keys a step independently of the schedule, matching the instant push after a condition skip', async () => {
    // The instant push may skip a condition-failed step 1 and send step 2
    // without moving the enrollment; the cron then re-schedules step 2 before
    // delivering it. Both must use the same key.
    const { db } = dueEnrollmentDb({ currentStepOrder: 1 });
    const line = acceptThen500Line();
    await tick(db, line.client);
    expect(line.push.mock.calls[0][2]).toBe(await createStepDeliveryRetryKey('fs1', 'step-2', null));
  });
});
