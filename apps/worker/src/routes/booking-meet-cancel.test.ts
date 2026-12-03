import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { LineClient } from '@line-crm/line-sdk';
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { Hono } from 'hono';
import type Database from 'better-sqlite3';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { registerMeetConsultation } from '../services/meet-consultation-reminders.js';
import booking from './booking.js';
import { syncConfirmedBookingToGoogle } from '../services/booking-calendar-sync.js';

vi.mock('../services/booking-calendar-sync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/booking-calendar-sync.js')>();
  return { ...actual, syncConfirmedBookingToGoogle: vi.fn(actual.syncConfirmedBookingToGoogle) };
});

// Regression (#440): オートウェビナーの即時予約は、予約の Google Calendar 予定に
// Meet 個別相談とリマインドを紐づけている。管理画面で予約を取り消したら、
// 相談とリマインドも取り消し、Meet の参加リンクを送り続けないこと。

const ACCOUNT = 'acc-meet';
const EVENT_ID = 'google-event-1';
const NOW = new Date('2026-08-08T00:00:00.000Z');

function seed(sqlite: Database.Database, externalEventId: string | null) {
  sqlite
    .prepare('INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret) VALUES(?,?,?,?,?)')
    .run(ACCOUNT, 'ch-meet', 'Meet Account', 'token', 'secret');
  sqlite
    .prepare('INSERT INTO friends(id,line_user_id,display_name,is_following,line_account_id) VALUES(?,?,?,1,?)')
    .run('friend-1', 'U-meet', 'Meet Friend', ACCOUNT);
  sqlite
    .prepare('INSERT INTO staff(id,line_account_id,name,display_name) VALUES(?,?,?,?)')
    .run('staff-1', ACCOUNT, 'staff', 'Staff');
  sqlite
    .prepare('INSERT INTO menus(id,line_account_id,name,duration_minutes,base_price) VALUES(?,?,?,?,?)')
    .run('menu-1', ACCOUNT, 'consultation', 60, 0);
  sqlite
    .prepare(
      `INSERT INTO bookings(id,line_account_id,friend_id,staff_id,menu_id,starts_at,ends_at,block_ends_at,
                            status,price_at_booking,requested_at,external_event_id)
       VALUES(?,?,?,?,?,?,?,?,'confirmed',0,?,?)`,
    )
    .run(
      'booking-1', ACCOUNT, 'friend-1', 'staff-1', 'menu-1',
      '2026-08-10T10:00:00.000Z', '2026-08-10T11:00:00.000Z', '2026-08-10T11:00:00.000Z',
      NOW.toISOString(), externalEventId,
    );
}

async function decideBooking(db: D1Database, action: 'approve' | 'cancel') {
  const app = new Hono();
  app.route('/', booking);
  const backgroundTasks: Promise<unknown>[] = [];
  const response = await app.request(
    `/api/booking/admin/requests/booking-1?account_id=${ACCOUNT}`,
    { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) },
    { DB: db },
    { waitUntil: (task: Promise<unknown>) => backgroundTasks.push(task), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext,
  );
  await Promise.all(backgroundTasks);
  return response;
}

const cancelBooking = (db: D1Database) => decideBooking(db, 'cancel');

describe('PATCH /api/booking/admin/requests/:id cancel', () => {
  let db: D1Database;
  let sqlite: Database.Database;

  beforeEach(() => {
    vi.spyOn(LineClient.prototype, 'pushMessage').mockResolvedValue(undefined);
    ({ db, sqlite } = sqliteD1());
    sqlite.exec(readFileSync(new NodeURL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  test('cancels the linked Meet consultation and its pending reminders', async () => {
    seed(sqlite, EVENT_ID);
    await registerMeetConsultation(db, {
      externalEventId: EVENT_ID,
      friendId: 'friend-1',
      title: '個別相談',
      startsAt: '2026-08-10T10:00:00.000Z',
      endsAt: '2026-08-10T11:00:00.000Z',
      meetUrl: 'https://meet.google.com/abc-defg-hij',
    }, NOW);

    const res = await cancelBooking(db);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'cancelled' });
    expect(sqlite.prepare('SELECT status FROM bookings WHERE id = ?').get('booking-1')).toEqual({ status: 'cancelled' });
    expect(sqlite.prepare('SELECT status FROM meet_consultations WHERE external_event_id = ?').get(EVENT_ID))
      .toEqual({ status: 'cancelled' });
    expect(sqlite.prepare('SELECT DISTINCT status FROM meet_consultation_reminders').all())
      .toEqual([{ status: 'cancelled' }]);
  });

  test('notifies the customer once when staff cancel a confirmed booking without a calendar event', async () => {
    seed(sqlite, null);

    const res = await cancelBooking(db);

    expect(res.status).toBe(200);
    expect(sqlite.prepare('SELECT status FROM bookings WHERE id = ?').get('booking-1')).toEqual({ status: 'cancelled' });

    const retry = await cancelBooking(db);
    expect(retry.status).toBe(409);
    expect(LineClient.prototype.pushMessage).toHaveBeenCalledTimes(1);
    expect(LineClient.prototype.pushMessage).toHaveBeenCalledWith('U-meet', [{
      type: 'text',
      text: 'お店にてご予約をキャンセルいたしました。\nメニュー: consultation\n担当: Staff\n日時: 2026-08-10 19:00',
    }]);
  });

  test('does not send the confirmation when the booking is cancelled while approval is syncing', async () => {
    seed(sqlite, null);
    sqlite.prepare("UPDATE bookings SET status = 'requested' WHERE id = ?").run('booking-1');
    vi.mocked(syncConfirmedBookingToGoogle).mockImplementationOnce(async () => {
      expect((await cancelBooking(db)).status).toBe(200);
      return { synced: false };
    });

    const res = await decideBooking(db, 'approve');

    expect(res.status).toBe(200);
    expect(LineClient.prototype.pushMessage).toHaveBeenCalledTimes(1);
    expect(LineClient.prototype.pushMessage).toHaveBeenCalledWith('U-meet', [
      expect.objectContaining({ text: expect.stringContaining('キャンセルいたしました') }),
    ]);
  });
});
