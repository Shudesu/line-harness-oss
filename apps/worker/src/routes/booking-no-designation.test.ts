import { beforeEach, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { Hono } from 'hono';
import type Database from 'better-sqlite3';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import booking from './booking.js';

// 「指名なし」枠の予約は、仮想スタッフではなく空いている実スタッフに入ること。

const ACCOUNT = 'acc-any';
const DATE = '2030-01-05'; // Saturday
const AT_10 = '2030-01-05T01:00:00.000Z'; // 10:00 JST

function addStaff(sqlite: Database.Database, id: string, optional: 0 | 1, override: number | null = null) {
  sqlite
    .prepare('INSERT INTO staff(id,line_account_id,name,display_name,is_designation_optional) VALUES(?,?,?,?,?)')
    .run(id, ACCOUNT, id, id, optional);
  sqlite
    .prepare('INSERT INTO staff_menus(staff_id,menu_id,override_duration_minutes) VALUES(?,?,?)')
    .run(id, 'menu-1', override);
}

function addHours(sqlite: Database.Database, staffId: string) {
  sqlite
    .prepare('INSERT INTO staff_availability_rules(id,staff_id,weekday,start_time,end_time) VALUES(?,?,6,?,?)')
    .run(`rule-${staffId}`, staffId, '10:00', '12:00');
}

// D1 は `?1` 形式の番号付き指定を受けるが better-sqlite3 は受けないので、位置指定へ直す。
function withNumberedParams(inner: D1Database): D1Database {
  return {
    batch: (statements: D1PreparedStatement[]) => inner.batch(statements),
    prepare(sql: string) {
      const order = [...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]) - 1);
      if (order.length === 0) return inner.prepare(sql);
      const statement = inner.prepare(sql.replace(/\?\d+/g, '?'));
      return { bind: (...args: unknown[]) => statement.bind(...order.map((i) => args[i])) };
    },
  } as unknown as D1Database;
}

describe('指名なし予約の割当', () => {
  let db: D1Database;
  let sqlite: Database.Database;

  beforeEach(() => {
    ({ db, sqlite } = sqliteD1());
    sqlite.exec(
      readFileSync(new NodeURL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8'),
    );
    sqlite
      .prepare('INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret) VALUES(?,?,?,?,?)')
      .run(ACCOUNT, 'ch-any', 'Any', 'token', 'secret');
    sqlite
      .prepare('INSERT INTO friends(id,line_user_id,display_name,is_following,line_account_id) VALUES(?,?,?,1,?)')
      .run('friend-1', 'U-any', 'Friend', ACCOUNT);
    sqlite
      .prepare('INSERT INTO menus(id,line_account_id,name,duration_minutes,base_price) VALUES(?,?,?,?,?)')
      .run('menu-1', ACCOUNT, 'cut', 60, 1000);
  });

  async function request(path: string, init?: RequestInit) {
    const app = new Hono();
    app.route('/', booking);
    return app.request(
      `${path}${path.includes('?') ? '&' : '?'}account_id=${ACCOUNT}`,
      init,
      { DB: withNumberedParams(db) },
      { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext,
    );
  }

  const book = (staffId: string, startsAt = AT_10) =>
    request('/api/booking/admin/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ friend_id: 'friend-1', menu_id: 'menu-1', staff_id: staffId, starts_at: startsAt }),
    });

  const booked = () =>
    sqlite.prepare('SELECT staff_id, ends_at FROM bookings ORDER BY staff_id').all();

  async function starts(staffId: string) {
    const res = await request(
      `/api/booking/admin/availability?menu_id=menu-1&staff_id=${staffId}&from=${DATE}&to=${DATE}`,
    );
    const body = (await res.json()) as { by_staff: Array<{ staff_id: string; slots: Array<{ start: string }> }> };
    expect(Object.keys(body).sort()).toEqual(['by_staff', 'calendar_sync']);
    return body.by_staff.map((e) => [e.staff_id, e.slots.map((s) => s.start)]);
  }

  test('実スタッフの人数まで受け付け、仮想スタッフには予約を入れない', async () => {
    addStaff(sqlite, 'any', 1);
    addStaff(sqlite, 's1', 0);
    addStaff(sqlite, 's2', 0);
    addHours(sqlite, 's1');
    addHours(sqlite, 's2');

    expect((await book('any')).status).toBe(201);
    expect((await book('any')).status).toBe(201);
    expect((await book('any')).status).toBe(422);
    expect(booked().map((b) => (b as { staff_id: string }).staff_id)).toEqual(['s1', 's2']);
    expect(await starts('any')).toEqual([['any', ['11:00']]]);
  });

  test('所要時間は指名なし枠の設定を使う', async () => {
    addStaff(sqlite, 'any', 1, 90);
    addStaff(sqlite, 's1', 0, 30);
    addHours(sqlite, 's1');

    expect(await starts('any')).toEqual([['any', ['10:00', '10:30']]]);
    expect((await book('any')).status).toBe(201);
    expect(booked()).toEqual([{ staff_id: 's1', ends_at: '2030-01-05T02:30:00.000Z' }]);
  });

  test('実スタッフがいないメニューでは、指名なし枠を従来どおり 1 つの枠として扱う', async () => {
    addStaff(sqlite, 'any', 1);
    addHours(sqlite, 'any');

    expect(await starts('any')).toEqual([['any', ['10:00', '10:30', '11:00']]]);
    expect((await book('any')).status).toBe(201);
    expect(booked().map((b) => (b as { staff_id: string }).staff_id)).toEqual(['any']);
  });

  test('スタッフ指定なしの一覧でも指名なし枠は和集合になる', async () => {
    addStaff(sqlite, 'any', 1);
    addStaff(sqlite, 's1', 0);
    addHours(sqlite, 's1');

    const res = await request(`/api/booking/admin/availability?menu_id=menu-1&from=${DATE}&to=${DATE}`);
    const body = (await res.json()) as { by_staff: Array<{ staff_id: string; slots: unknown[] }> };
    expect(body.by_staff.map((e) => [e.staff_id, e.slots.length])).toEqual([['any', 3], ['s1', 3]]);
  });

  const addLegacyBooking = (staffId: string) =>
    sqlite
      .prepare(
        `INSERT INTO bookings(id,line_account_id,friend_id,staff_id,menu_id,starts_at,ends_at,block_ends_at,
                              status,price_at_booking,requested_at)
         VALUES(?,?,'friend-1',?,'menu-1',?,?,?,'confirmed',0,?)`,
      )
      .run(`legacy-${staffId}`, ACCOUNT, staffId, AT_10, '2030-01-05T02:00:00.000Z', '2030-01-05T02:00:00.000Z', AT_10);

  test('指名なし枠の行に残っている予約の時刻は、指名なしでは受け付けない', async () => {
    addStaff(sqlite, 'any', 1);
    addStaff(sqlite, 'any2', 1);
    addStaff(sqlite, 's1', 0);
    addHours(sqlite, 's1');
    addLegacyBooking('any2');

    expect(await starts('any')).toEqual([['any', ['11:00']]]);
    expect((await book('any')).status).toBe(422);
    // 指名予約はこれまでどおり本人の空きで決まる
    expect((await book('s1')).status).toBe(201);
  });

  test('メニューを外した・停止した指名なし枠の行に残る予約も、指名なしの時刻をふさぐ', async () => {
    addStaff(sqlite, 'any', 1);
    addStaff(sqlite, 'unoffered', 1);
    addStaff(sqlite, 'stopped', 1);
    addStaff(sqlite, 's1', 0);
    addHours(sqlite, 's1');
    sqlite.prepare("DELETE FROM staff_menus WHERE staff_id = 'unoffered'").run();
    sqlite.prepare("UPDATE staff SET is_active = 0 WHERE id = 'stopped'").run();

    for (const legacy of ['unoffered', 'stopped']) {
      addLegacyBooking(legacy);
      expect(await starts('any')).toEqual([['any', ['11:00']]]);
      expect((await book('any')).status).toBe(422);
      sqlite.prepare('DELETE FROM bookings').run();
    }
  });

  async function withCustomer(run: (send: (key: string, startsAt?: string) => ReturnType<typeof request>) => Promise<void>) {
    sqlite.prepare("UPDATE line_accounts SET liff_id = '123-any' WHERE id = ?").run(ACCOUNT);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ sub: 'U-any' })));
    try {
      await run(async (key, startsAt = AT_10) =>
        request('/api/liff/booking/requests?liffId=123-any', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token', 'Idempotency-Key': key },
          body: JSON.stringify({ menu_id: 'menu-1', staff_id: 'any', starts_at: startsAt }),
        }));
    } finally {
      vi.unstubAllGlobals();
    }
  }

  test('同じ Idempotency-Key の同時送信は、指名なしでも予約 1 件になる', async () => {
    addStaff(sqlite, 'any', 1);
    addStaff(sqlite, 's1', 0);
    addStaff(sqlite, 's2', 0);
    addHours(sqlite, 's1');
    addHours(sqlite, 's2');
    await withCustomer(async (send) => {

      const responses = await Promise.all([send('key-1'), send('key-1')]);
      expect(responses.map((r) => r.status)).toEqual([201, 201]);
      const [first, second] = (await Promise.all(responses.map((r) => r.json()))) as Array<{ booking_id: string }>;
      expect(second.booking_id).toBe(first.booking_id);
      expect(booked()).toHaveLength(1);

      // 別の送信は、残りのスタッフに入る
      expect((await send('key-2')).status).toBe(201);
      expect(booked()).toHaveLength(2);
    });
  });

  test('空きが 1 人でも、2 通目が空き確認の前に 1 通目に追い越されたら同じ予約を返す', async () => {
    addStaff(sqlite, 'any', 1);
    addStaff(sqlite, 's1', 0);
    addHours(sqlite, 's1');
    await withCustomer(async (send) => {
      expect((await send('key-1')).status).toBe(201);
      // 2 通目がキャッシュを読んだ時点では、1 通目の応答はまだ保存されていない。
      sqlite.prepare('DELETE FROM booking_idempotency_keys').run();
      const retry = await send('key-1');
      expect(retry.status).toBe(201);
      expect(booked()).toHaveLength(1);
    });
  });

  test('期限切れ後に Idempotency-Key を使い回しても、古い予約を成功として返さない', async () => {
    addStaff(sqlite, 'any', 1);
    addStaff(sqlite, 's1', 0);
    addHours(sqlite, 's1');
    await withCustomer(async (send) => {
      expect((await send('key-1')).status).toBe(201);
      sqlite.prepare('DELETE FROM booking_idempotency_keys').run();
      // 別の時刻なら新しい予約になる
      expect((await send('key-1', '2030-01-05T02:00:00.000Z')).status).toBe(201);
      expect(booked()).toHaveLength(2);
      // 取り消された予約は成功として返さない
      sqlite.prepare("UPDATE bookings SET status = 'cancelled'").run();
      sqlite.prepare('DELETE FROM booking_idempotency_keys').run();
      expect((await send('key-1')).status).toBe(409);
    });
  });

  test('受付時間を持つ指名なし枠は、独立した 1 つの枠のまま', async () => {
    addStaff(sqlite, 'any', 1);
    addStaff(sqlite, 's1', 0);
    addHours(sqlite, 'any');
    addHours(sqlite, 's1');

    expect((await book('any')).status).toBe(201);
    expect((await book('any')).status).toBe(422);
    expect(booked().map((b) => (b as { staff_id: string }).staff_id)).toEqual(['any']);
  });

  test('今日以降のシフトか Google カレンダーを持つ指名なし枠もまとめない', async () => {
    addStaff(sqlite, 'shift', 1);
    addStaff(sqlite, 'cal', 1);
    addStaff(sqlite, 's1', 0);
    addHours(sqlite, 's1');
    sqlite
      .prepare('INSERT INTO staff_shifts(id,staff_id,work_date,start_time,end_time) VALUES(?,?,?,?,?)')
      .run('sh', 'shift', DATE, '11:00', '12:00');
    sqlite
      .prepare('INSERT INTO google_calendar_connections(id,line_account_id,staff_id,calendar_id,auth_type) VALUES(?,?,?,?,?)')
      .run('gc', ACCOUNT, 'cal', 'cal@example.com', 'oauth');

    expect(await starts('shift')).toEqual([['shift', ['11:00']]]);
    expect((await book('cal')).status).toBe(422);
    expect(booked()).toEqual([]);
  });

  test('独立した指名なし枠の予約は、まとめ方式の空き枠を減らさない', async () => {
    addStaff(sqlite, 'any', 1);
    addStaff(sqlite, 'room', 1);
    addStaff(sqlite, 's1', 0);
    addHours(sqlite, 'room');
    addHours(sqlite, 's1');
    addLegacyBooking('room');

    expect(await starts('any')).toEqual([['any', ['10:00', '10:30', '11:00']]]);
    expect((await book('any')).status).toBe(201);
  });

  test('実スタッフが 100 人を超えても空き枠を返せる (バインドは 1 つ)', async () => {
    addStaff(sqlite, 'any', 1);
    for (let i = 0; i < 120; i++) addStaff(sqlite, `s${i}`, 0);
    addHours(sqlite, 's119');
    const bound: number[] = [];
    const inner = db;
    db = {
      batch: (statements: D1PreparedStatement[]) => inner.batch(statements),
      prepare(sql: string) {
        const statement = inner.prepare(sql);
        return {
          bind(...args: unknown[]) {
            bound.push(args.length);
            return statement.bind(...args);
          },
        };
      },
    } as unknown as D1Database;

    expect((await book('any')).status).toBe(201);
    expect(Math.max(...bound)).toBeLessThanOrEqual(100);
  });

  test('D1 のクエリ数はスタッフの人数で増えない', async () => {
    addStaff(sqlite, 'any', 1);
    addStaff(sqlite, 's0', 0);
    addHours(sqlite, 's0');
    const inner = db;
    let queries = 0;
    db = {
      batch: (statements: D1PreparedStatement[]) => inner.batch(statements),
      prepare(sql: string) {
        queries += 1;
        return inner.prepare(sql);
      },
    } as unknown as D1Database;
    await starts('any');
    const small = queries;
    for (let i = 1; i < 100; i++) addStaff(sqlite, `s${i}`, 0);
    queries = 0;
    await starts('any');
    expect(queries).toBe(small);
  });
});
