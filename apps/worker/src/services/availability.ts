// Booking availability calculation.
// `computeSlots` is a pure function over Interval[]; `getAvailability`
// is the high-level entry point that fetches working hours, busy intervals,
// and applies lead-time / virtual-staff rules.

import type { AvailabilityByStaff } from './booking-types.js';
import { SLOT_GRANULARITY_MINUTES } from './booking-types.js';
import { getConnectionGoogleBusy, type StaffCalendarConnection } from './booking-calendar-sync.js';
import type { GoogleCalendarCredentials } from './google-oauth.js';

export interface Interval {
  start: string; // HH:MM
  end: string;   // HH:MM
}

export interface ComputeSlotsInput {
  working: Interval[];
  busy: Interval[];
  menu: { duration_minutes: number; buffer_after_minutes: number };
  granularityMinutes: number;
}

function toMin(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function fromMin(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function subtract(working: Interval[], busy: Interval[]): { start: number; end: number }[] {
  let intervals = working.map((w) => ({ start: toMin(w.start), end: toMin(w.end) }));
  for (const b of busy) {
    const bs = toMin(b.start);
    const be = toMin(b.end);
    const next: { start: number; end: number }[] = [];
    for (const iv of intervals) {
      if (be <= iv.start || bs >= iv.end) {
        next.push(iv);
        continue;
      }
      if (bs > iv.start) next.push({ start: iv.start, end: Math.min(bs, iv.end) });
      if (be < iv.end) next.push({ start: Math.max(be, iv.start), end: iv.end });
    }
    intervals = next;
  }
  return intervals;
}

export function computeSlots(input: ComputeSlotsInput): Interval[] {
  const occupy = input.menu.duration_minutes + input.menu.buffer_after_minutes;
  const display = input.menu.duration_minutes;
  const granularity = input.granularityMinutes;

  const available = subtract(input.working, input.busy);
  const out: Interval[] = [];
  for (const iv of available) {
    let t = Math.ceil(iv.start / granularity) * granularity;
    if (t < iv.start) t = iv.start;
    while (t + occupy <= iv.end) {
      out.push({ start: fromMin(t), end: fromMin(t + display) });
      t += granularity;
    }
  }
  return out;
}

// ----------------------------------------------------------------
// DB layer

const JST_OFFSET_MS = 9 * 60 * 60_000;

function jstDateStr(d: Date): string {
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

function jstHHMM(d: Date): string {
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(11, 16);
}

function eachDate(from: string, to: string): string[] {
  const out: string[] = [];
  const cur = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

export interface GetAvailabilityParams {
  lineAccountId: string;
  menuId: string;
  staffId?: string;
  from: string; // YYYY-MM-DD JST
  to: string;
  now: Date;
  minLeadTimeMinutes: number;
  googleCredentials?: GoogleCalendarCredentials;
}

export interface CalendarSyncState {
  staff_id: string;
  configured: boolean;
  ok: boolean;
  error?: 'unavailable';
}

function weekdayForDate(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

function googleBusyForJstDate(
  intervals: Array<{ start: string; end: string }>,
  date: string,
): Interval[] {
  const dayStart = new Date(`${date}T00:00:00+09:00`).getTime();
  const dayEnd = dayStart + 24 * 60 * 60_000;
  return intervals.flatMap((interval) => {
    const start = Math.max(new Date(interval.start).getTime(), dayStart);
    const end = Math.min(new Date(interval.end).getTime(), dayEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) return [];
    const startMin = Math.floor((start - dayStart) / 60_000);
    const endMin = Math.ceil((end - dayStart) / 60_000);
    return [{ start: fromMin(startMin), end: fromMin(endMin) }];
  });
}

export interface AvailabilityResult {
  by_staff: AvailabilityByStaff[];
  calendar_sync: CalendarSyncState[];
}

export async function getAvailability(
  db: D1Database,
  params: GetAvailabilityParams,
): Promise<AvailabilityResult> {
  const menu = await db
    .prepare(
      `SELECT m.duration_minutes, m.buffer_after_minutes,
              sm.override_duration_minutes AS override_duration,
              sm.override_price AS override_price
         FROM menus m
         LEFT JOIN staff_menus sm ON sm.menu_id = m.id AND sm.staff_id = ?2
        WHERE m.id = ?1 AND m.line_account_id = ?3
          AND m.deleted_at IS NULL AND m.is_active = 1`,
    )
    .bind(params.menuId, params.staffId ?? '', params.lineAccountId)
    .first<{
      duration_minutes: number;
      buffer_after_minutes: number;
      override_duration: number | null;
    }>();
  if (!menu) {
    return { by_staff: [], calendar_sync: [] };
  }

  // SQL とパラメータ数を一致させる。staffId 未指定時の no-WHERE バリアントは
  // ?1 と ?2 だけを参照するので bind() も 2 引数に留める。多いと D1 が
  // "Wrong number of parameter bindings" で 500 を返す（本番再現確認済）。
  const staffStmt = params.staffId
    ? db
        .prepare(
          `SELECT s.id, s.display_name, s.is_designation_optional
             FROM staff s
             INNER JOIN staff_menus sm ON sm.staff_id = s.id AND sm.menu_id = ?2 AND sm.is_offered = 1
            WHERE s.line_account_id = ?1 AND s.is_active = 1 AND s.deleted_at IS NULL AND s.id = ?3`,
        )
        .bind(params.lineAccountId, params.menuId, params.staffId)
    : db
        .prepare(
          `SELECT s.id, s.display_name, s.is_designation_optional
             FROM staff s
             INNER JOIN staff_menus sm ON sm.staff_id = s.id AND sm.menu_id = ?2 AND sm.is_offered = 1
            WHERE s.line_account_id = ?1 AND s.is_active = 1 AND s.deleted_at IS NULL
            ORDER BY s.is_designation_optional DESC, s.sort_order ASC`,
        )
        .bind(params.lineAccountId, params.menuId);
  const staffRows = await staffStmt.all<{
    id: string;
    display_name: string;
    is_designation_optional: number;
  }>();
  if (!staffRows.results.length) return { by_staff: [], calendar_sync: [] };

  const schedules = await loadStaffSchedules(db, params, staffRows.results);
  const menuForCalc = {
    duration_minutes: menu.override_duration ?? menu.duration_minutes,
    buffer_after_minutes: menu.buffer_after_minutes,
  };
  return {
    by_staff: staffRows.results.map((s) => buildStaffAvailability(s, schedules, menuForCalc, params)),
    calendar_sync: schedules.calendarSync,
  };
}

/** Working hours, bookings and Google busy times for a set of staff. */
export async function loadStaffSchedules(
  db: D1Database,
  params: Pick<GetAvailabilityParams, 'lineAccountId' | 'from' | 'to' | 'googleCredentials'>,
  staffRows: Array<{ id: string }>,
  /** Staff whose bookings are needed but who never work (no hours, no calendar). */
  bookingsOnlyStaffIds: string[] = [],
) {
  // 1 パラメータの JSON 配列で渡し、D1 の 1 文 100 バインド上限に人数が当たらないようにする。
  const staffIdsJson = JSON.stringify(staffRows.map((s) => s.id));

  const shifts = await db
    .prepare(
      `SELECT staff_id, work_date, start_time, end_time
         FROM staff_shifts
        WHERE staff_id IN (SELECT value FROM json_each(?))
          AND work_date BETWEEN ? AND ?`,
    )
    .bind(staffIdsJson, params.from, params.to)
    .all<{ staff_id: string; work_date: string; start_time: string; end_time: string }>();

  const rules = await db
    .prepare(
      `SELECT staff_id, weekday, start_time, end_time
         FROM staff_availability_rules
        WHERE staff_id IN (SELECT value FROM json_each(?)) AND is_active = 1`,
    )
    .bind(staffIdsJson)
    .all<{ staff_id: string; weekday: number; start_time: string; end_time: string }>();

  // Coarse range filter: from の前日 00:00 UTC 〜 to の翌日 00:00 UTC で十分な余裕
  const rangeStart = new Date(`${params.from}T00:00:00Z`);
  rangeStart.setUTCDate(rangeStart.getUTCDate() - 1);
  const rangeEnd = new Date(`${params.to}T00:00:00Z`);
  rangeEnd.setUTCDate(rangeEnd.getUTCDate() + 1);

  const bookings = await db
    .prepare(
      `SELECT staff_id, starts_at, block_ends_at
         FROM bookings
        WHERE staff_id IN (SELECT value FROM json_each(?))
          AND status IN ('requested','confirmed')
          AND starts_at >= ?
          AND starts_at < ?
          AND block_ends_at > ?`,
    )
    // 下限は index で過去の予約を読み飛ばすため (枠の計算は開始日の予約だけを使う)。
    .bind(
      JSON.stringify([...new Set([...staffRows.map((s) => s.id), ...bookingsOnlyStaffIds])]),
      rangeStart.toISOString(),
      rangeEnd.toISOString(),
      rangeStart.toISOString(),
    )
    .all<{ staff_id: string; starts_at: string; block_ends_at: string }>();

  // 接続情報は 1 クエリでまとめて読む。Google を呼ぶのは接続済みのスタッフだけ。
  const connections = await db
    .prepare(
      `SELECT staff_id, id, calendar_id, auth_type, access_token, refresh_token
         FROM google_calendar_connections
        WHERE line_account_id = ? AND is_active = 1
          AND staff_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(params.lineAccountId, staffIdsJson)
    .all<StaffCalendarConnection & { staff_id: string }>();
  const googleBusyByStaff = new Map<string, Array<{ start: string; end: string }> | null>();
  const calendarSync: CalendarSyncState[] = [];
  for (const staff of staffRows) {
    const connection = connections.results.find((c) => c.staff_id === staff.id);
    if (!connection) {
      googleBusyByStaff.set(staff.id, null);
      calendarSync.push({ staff_id: staff.id, configured: false, ok: true });
      continue;
    }
    try {
      const busy = await getConnectionGoogleBusy(connection, params.googleCredentials ?? {}, {
        timeMin: new Date(`${params.from}T00:00:00+09:00`).toISOString(),
        timeMax: new Date(new Date(`${params.to}T00:00:00+09:00`).getTime() + 24 * 60 * 60_000).toISOString(),
      });
      googleBusyByStaff.set(staff.id, busy);
      calendarSync.push({ staff_id: staff.id, configured: true, ok: true });
    } catch (error) {
      // Configured calendar must fail closed. Showing slots while Google is
      // unreachable can create double bookings.
      console.error(`Google Calendar availability failed for staff=${staff.id}`, error);
      googleBusyByStaff.set(staff.id, []);
      calendarSync.push({ staff_id: staff.id, configured: true, ok: false, error: 'unavailable' });
    }
  }

  // スタッフ x 日付で引けるようにしておく。人数 x 日数ぶん全予約を走査しないため。
  const bookingsByStaffDate = new Map<string, Interval[]>();
  for (const b of bookings.results) {
    const key = staffDateKey(b.staff_id, jstDateStr(new Date(b.starts_at)));
    const day = bookingsByStaffDate.get(key) ?? [];
    day.push({ start: jstHHMM(new Date(b.starts_at)), end: jstHHMM(new Date(b.block_ends_at)) });
    bookingsByStaffDate.set(key, day);
  }

  // 同じキーが複数あるときは、先に読んだ行を使う。
  const shiftByStaffDate = new Map<string, { start_time: string; end_time: string }>();
  for (const r of shifts.results) {
    const key = staffDateKey(r.staff_id, r.work_date);
    if (!shiftByStaffDate.has(key)) shiftByStaffDate.set(key, r);
  }
  const ruleByStaffWeekday = new Map<string, { start_time: string; end_time: string }>();
  for (const r of rules.results) {
    const key = staffDateKey(r.staff_id, String(r.weekday));
    if (!ruleByStaffWeekday.has(key)) ruleByStaffWeekday.set(key, r);
  }

  return {
    shiftByStaffDate,
    ruleByStaffWeekday,
    staffWithHours: new Set([...shifts.results, ...rules.results].map((r) => r.staff_id)),
    bookings: bookings.results,
    bookingsByStaffDate,
    googleBusyByStaff,
    calendarSync,
  };
}

function staffDateKey(staffId: string, date: string): string {
  return JSON.stringify([staffId, date]);
}

export type StaffSchedules = Awaited<ReturnType<typeof loadStaffSchedules>>;

export function buildStaffAvailability(
  s: { id: string; display_name: string },
  schedules: StaffSchedules,
  menuForCalc: ComputeSlotsInput['menu'],
  params: Pick<GetAvailabilityParams, 'from' | 'to' | 'now' | 'minLeadTimeMinutes'>,
): AvailabilityByStaff {
  const {
    shiftByStaffDate, ruleByStaffWeekday, staffWithHours,
    bookingsByStaffDate, googleBusyByStaff, calendarSync,
  } = schedules;
  const minLeadAt = new Date(params.now.getTime() + params.minLeadTimeMinutes * 60_000);
  const slots: AvailabilityByStaff['slots'] = [];
  const hasWorkingHours = staffWithHours.has(s.id);
  const result = {
    staff_id: s.id,
    display_name: s.display_name,
    slots,
    has_working_hours: hasWorkingHours,
  };
  const syncState = calendarSync.find((state) => state.staff_id === s.id);
  if (syncState?.configured && !syncState.ok) return result;
  for (const date of eachDate(params.from, params.to)) {
    const shift = shiftByStaffDate.get(staffDateKey(s.id, date));
    const rule = ruleByStaffWeekday.get(staffDateKey(s.id, String(weekdayForDate(date))));
    const working = shift ?? rule;
    if (!working) continue;
    // 下で Google の予定を足すので、共有している配列は複製する。
    const dayBookings = [...(bookingsByStaffDate.get(staffDateKey(s.id, date)) ?? [])];
    const googleBusy = googleBusyByStaff.get(s.id);
    if (googleBusy) dayBookings.push(...googleBusyForJstDate(googleBusy, date));
    const daySlots = computeSlots({
      working: [{ start: working.start_time, end: working.end_time }],
      busy: dayBookings,
      menu: menuForCalc,
      granularityMinutes: SLOT_GRANULARITY_MINUTES,
    });
    for (const slot of daySlots) {
      const slotStartUtc = new Date(`${date}T${slot.start}:00+09:00`);
      if (slotStartUtc < minLeadAt) continue;
      slots.push({ date, start: slot.start, end: slot.end });
    }
  }
  return result;
}
