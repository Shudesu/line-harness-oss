import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LineClient } from '@line-crm/line-sdk';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { createReminderRetryKey, processReminderDeliveries } from './reminder-delivery.js';

vi.mock('./stealth.js', () => ({ sleep: async () => {}, addJitter: () => 0 }));

const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');
const UUID_V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('createReminderRetryKey', () => {
  it('is stable for the same registration and step, and UUID-shaped', async () => {
    const key = await createReminderRetryKey('fr-1', 'step-1');
    expect(key).toMatch(UUID_V5);
    expect(await createReminderRetryKey('fr-1', 'step-1')).toBe(key);
    expect(await createReminderRetryKey('fr-2', 'step-1')).not.toBe(key);
    expect(await createReminderRetryKey('fr-1', 'step-2')).not.toBe(key);
  });
});

/**
 * OSS #537. A fake LINE push endpoint that behaves like the real one with
 * X-Line-Retry-Key: the first request with a key is delivered, a later one
 * with the same key gets 409 + x-line-accepted-request-id and is not delivered.
 */
describe('processReminderDeliveries — no duplicate pushes (OSS #537)', () => {
  let fixture: ReturnType<typeof sqliteD1>;
  let delivered: Array<{ to: string; retryKey: string | null }>;
  let acceptedKeys: Set<string>;
  let failNextResponse: boolean;

  beforeEach(() => {
    fixture = sqliteD1();
    fixture.sqlite.exec(schema);
    fixture.sqlite.exec(`
      INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret) VALUES('a','channel-a','A','token-a','secret');
      INSERT INTO friends(id,line_user_id,line_account_id,display_name) VALUES('fa','line-fa','a','A');
      INSERT INTO reminders(id,name,line_account_id) VALUES('reminder','Test','a');
      INSERT INTO reminder_steps(id,reminder_id,offset_minutes,message_type,message_content) VALUES('step','reminder',0,'text','hello');
      INSERT INTO friend_reminders(id,friend_id,reminder_id,target_date) VALUES('fr','fa','reminder','2020-01-01T00:00:00Z');
    `);
    delivered = [];
    acceptedKeys = new Set();
    failNextResponse = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(String(input)).toMatch(/\/v2\/bot\/message\/push$/);
      // Yield so overlapping runs interleave like two real cron invocations.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const headers = new Headers(init?.headers);
      const retryKey = headers.get('X-Line-Retry-Key');
      if (retryKey && acceptedKeys.has(retryKey)) {
        return new Response('{"message":"The retry key is already accepted"}', {
          status: 409,
          headers: { 'x-line-accepted-request-id': 'req-original' },
        });
      }
      if (retryKey) acceptedKeys.add(retryKey);
      const body = JSON.parse(String(init?.body)) as { to: string };
      delivered.push({ to: body.to, retryKey });
      if (failNextResponse) {
        failNextResponse = false;
        // LINE accepted and delivered the push, but the response is a 5xx.
        return new Response('upstream error', { status: 502, statusText: 'Bad Gateway' });
      }
      return new Response('{}', { status: 200 });
    });
  });

  afterEach(() => {
    fixture.sqlite.close();
    vi.restoreAllMocks();
  });

  const count = (sql: string) => (fixture.sqlite.prepare(sql).get() as { n: number }).n;

  it('sends the step with the key derived from the registration and the step', async () => {
    await processReminderDeliveries(fixture.db, new LineClient('unused'));
    expect(delivered).toEqual([{ to: 'line-fa', retryKey: await createReminderRetryKey('fr', 'step') }]);
    expect(count('SELECT COUNT(*) n FROM friend_reminder_deliveries')).toBe(1);
    expect(count("SELECT COUNT(*) n FROM messages_log WHERE source='reminder'")).toBe(1);
  });

  it('does not deliver twice when LINE accepted the push but the response failed', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    failNextResponse = true;
    await processReminderDeliveries(fixture.db, new LineClient('unused'));
    // Nothing recorded — the next cron run retries the step.
    expect(count('SELECT COUNT(*) n FROM friend_reminder_deliveries')).toBe(0);
    await processReminderDeliveries(fixture.db, new LineClient('unused'));
    errorSpy.mockRestore();

    expect(delivered).toHaveLength(1);
    expect(count('SELECT COUNT(*) n FROM friend_reminder_deliveries')).toBe(1);
    expect(count("SELECT COUNT(*) n FROM messages_log WHERE source='reminder'")).toBe(1);
    expect((fixture.sqlite.prepare('SELECT status FROM friend_reminders').get() as { status: string }).status).toBe('completed');
  });

  it('delivers and logs once when two cron runs overlap', async () => {
    await Promise.all([
      processReminderDeliveries(fixture.db, new LineClient('unused')),
      processReminderDeliveries(fixture.db, new LineClient('unused')),
    ]);
    expect(fetch).toHaveBeenCalledTimes(2); // both runs read the step as due
    expect(delivered).toHaveLength(1);
    expect(count('SELECT COUNT(*) n FROM friend_reminder_deliveries')).toBe(1);
    expect(count("SELECT COUNT(*) n FROM messages_log WHERE source='reminder'")).toBe(1);
  });
});
