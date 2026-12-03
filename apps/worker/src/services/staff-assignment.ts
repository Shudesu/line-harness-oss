// 指名なし予約の空き枠と担当スタッフ割当。
//
// 「指名なし枠」は is_designation_optional を立てた仮想スタッフ行として表現されて
// いる。この行に予約を入れてしまうと仮想スタッフが 1 件しか同時に受けられないため、
// 実スタッフが 3 名空いていても指名なしでは 1 件しか取れない。
//
// そこでサロン予約では、指名なし枠の空きを実スタッフの空きの和集合とし、予約確定時に
// 実スタッフへ割り当てる。候補の並びは
//   1. その時刻に対応可能なスタッフを抽出
//   2. 当日の予約件数が少ないスタッフを優先
//   3. 同数ならスタッフ ID 順 (決定性のため)
// とする。呼び出し側は先頭から順に INSERT を試し、競合したら次の候補へ進む。
//
// そのメニューに対応する実スタッフがいない場合は、指名なし枠を従来どおり
// 自分のシフトを持つ 1 つの枠として扱う。

import {
  buildStaffAvailability,
  getAvailability,
  loadStaffSchedules,
  type CalendarSyncState,
  type GetAvailabilityParams,
  type StaffSchedules,
} from './availability.js';
import type { AvailabilityByStaff } from './booking-types.js';

export interface SalonAvailability {
  by_staff: AvailabilityByStaff[];
  calendar_sync: CalendarSyncState[];
  /** 実スタッフ全体の人数で空きを判定した場合のみ (staffId 指定時)。 */
  pool?: {
    /** 実スタッフごとの空き枠。 */
    assignable: AvailabilityByStaff[];
    /** この行に直接入っている予約も、実スタッフ 1 名分を押さえているものとして数える。 */
    optionalStaffIds: string[];
  };
}

interface OfferedStaff {
  id: string;
  display_name: string;
  is_designation_optional: number;
  duration_minutes: number;
  buffer_after_minutes: number;
}

export async function getSalonAvailability(
  db: D1Database,
  params: GetAvailabilityParams,
): Promise<SalonAvailability> {
  const { results: offered } = await db
    .prepare(
      `SELECT s.id, s.display_name, s.is_designation_optional,
              COALESCE(sm.override_duration_minutes, m.duration_minutes) AS duration_minutes,
              m.buffer_after_minutes
         FROM staff s
         INNER JOIN staff_menus sm ON sm.staff_id = s.id AND sm.menu_id = ?2 AND sm.is_offered = 1
         INNER JOIN menus m ON m.id = sm.menu_id AND m.line_account_id = ?1
          AND m.deleted_at IS NULL AND m.is_active = 1
        WHERE s.line_account_id = ?1 AND s.is_active = 1 AND s.deleted_at IS NULL
        ORDER BY s.is_designation_optional DESC, s.sort_order ASC`,
    )
    .bind(params.lineAccountId, params.menuId)
    .all<OfferedStaff>();
  const requested = offered.filter((s) => !params.staffId || s.id === params.staffId);
  const real = offered.filter((s) => !s.is_designation_optional);
  const optionalStaffIds = offered.filter((s) => s.is_designation_optional).map((s) => s.id);
  if (requested.length === 0 || real.length === 0 || optionalStaffIds.length === 0) {
    return getAvailability(db, params);
  }
  // 実スタッフの指名は、指名なし枠の行に予約が残っていなければ本人の空きだけで決まる。
  if (
    params.staffId
    && !requested[0].is_designation_optional
    && !(await hasUnassignedBooking(db, optionalStaffIds, params.from, params.to))
  ) {
    return getAvailability(db, params);
  }

  // スケジュール・予約・Google カレンダーは 1 回だけ読み、所要時間ごとの計算で使い回す。
  const schedules = await loadStaffSchedules(db, params, real, optionalStaffIds);
  // 指名なし枠を指定しない一覧では、実スタッフの行はメニュー標準の所要時間。
  const baseDuration = params.staffId ? null : await menuDuration(db, params);

  let pool: SalonAvailability['pool'];
  const by_staff: AvailabilityByStaff[] = [];
  const calendarSync: CalendarSyncState[] = [];
  for (const s of requested) {
    // 価格と同じく所要時間も、顧客が選んだ行の提示値に揃える。
    const menu = {
      duration_minutes: s.is_designation_optional ? s.duration_minutes : baseDuration ?? s.duration_minutes,
      buffer_after_minutes: s.buffer_after_minutes,
    };
    const assignable = real.map((r) => buildStaffAvailability(r, schedules, menu, params));
    const open = openSlots(assignable, schedules, optionalStaffIds, s.buffer_after_minutes);
    if (params.staffId) pool = { assignable, optionalStaffIds };

    const own = assignable.find((e) => e.staff_id === s.id);
    if (own) {
      by_staff.push({ ...own, slots: own.slots.filter((slot) => open.has(slotKey(slot))) });
      calendarSync.push(...schedules.calendarSync.filter((c) => c.staff_id === s.id));
      continue;
    }
    // 空き枠がなく、かつ Google カレンダーを読めなかったスタッフがいるときは
    // 「満席」ではなく「確認できない」と伝える。
    const unavailable = open.size === 0 && schedules.calendarSync.some((c) => !c.ok);
    by_staff.push({
      staff_id: s.id,
      display_name: s.display_name,
      slots: [...open.keys()].sort().map((key) => open.get(key)!),
      has_working_hours: assignable.some((e) => e.has_working_hours),
    });
    calendarSync.push({
      staff_id: s.id,
      configured: schedules.calendarSync.some((c) => c.configured),
      ok: !unavailable,
      ...(unavailable ? { error: 'unavailable' as const } : {}),
    });
  }
  return { by_staff, calendar_sync: calendarSync, ...(pool ? { pool } : {}) };
}

type Slot = AvailabilityByStaff['slots'][number];

const slotKey = (slot: Slot) => `${slot.date} ${slot.start}`;

async function hasUnassignedBooking(
  db: D1Database,
  optionalStaffIds: string[],
  from: string,
  to: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM bookings
        WHERE staff_id IN (SELECT value FROM json_each(?))
          AND status IN ('requested','confirmed')
          AND starts_at < ?
          AND block_ends_at > ?
        LIMIT 1`,
    )
    .bind(
      JSON.stringify(optionalStaffIds),
      new Date(new Date(`${to}T00:00:00+09:00`).getTime() + 24 * 60 * 60_000).toISOString(),
      new Date(`${from}T00:00:00+09:00`).toISOString(),
    )
    .first();
  return row !== null;
}

/**
 * 実スタッフの空き枠の和集合。指名なし枠の行に直接入っている予約 (この仕組みより前の
 * 予約など) は実スタッフの誰かが対応するので、その件数より空きが多い時刻だけ残す。
 */
function openSlots(
  assignable: AvailabilityByStaff[],
  schedules: StaffSchedules,
  optionalStaffIds: string[],
  bufferMinutes: number,
): Map<string, Slot> {
  const free = new Map<string, { slot: Slot; count: number }>();
  for (const entry of assignable) {
    for (const slot of entry.slots) {
      const seen = free.get(slotKey(slot));
      if (seen) seen.count += 1;
      else free.set(slotKey(slot), { slot, count: 1 });
    }
  }
  const unassigned = schedules.bookings.filter((b) => optionalStaffIds.includes(b.staff_id));
  const open = new Map<string, Slot>();
  for (const [key, { slot, count }] of free) {
    const start = Date.parse(`${slot.date}T${slot.start}:00+09:00`);
    const blockEnd = Date.parse(`${slot.date}T${slot.end}:00+09:00`) + bufferMinutes * 60_000;
    const reserved = unassigned.filter(
      (b) => Date.parse(b.starts_at) < blockEnd && Date.parse(b.block_ends_at) > start,
    ).length;
    if (count > reserved) open.set(key, slot);
  }
  return open;
}

async function menuDuration(db: D1Database, params: GetAvailabilityParams): Promise<number> {
  const menu = await db
    .prepare(`SELECT duration_minutes FROM menus WHERE id = ? AND line_account_id = ?`)
    .bind(params.menuId, params.lineAccountId)
    .first<{ duration_minutes: number }>();
  return menu!.duration_minutes;
}

/**
 * 実スタッフの空き枠の和集合。指名なし枠の行に直接入っている予約 (この仕組みより前の
 * 予約など) は実スタッフの誰かが対応するので、その件数より空きが多い時刻だけ残す。
 */
function mergeSlots(
  assignable: AvailabilityByStaff[],
  schedules: StaffSchedules,
  optionalStaffIds: string[],
  bufferMinutes: number,
): AvailabilityByStaff['slots'] {
  const free = new Map<string, { slot: AvailabilityByStaff['slots'][number]; count: number }>();
  for (const entry of assignable) {
    for (const slot of entry.slots) {
      const key = `${slot.date} ${slot.start}`;
      const seen = free.get(key);
      if (seen) seen.count += 1;
      else free.set(key, { slot, count: 1 });
    }
  }
  const unassigned = schedules.bookings.filter((b) => optionalStaffIds.includes(b.staff_id));
  return [...free.keys()]
    .sort()
    .map((key) => free.get(key)!)
    .filter(({ slot, count }) => {
      const start = Date.parse(`${slot.date}T${slot.start}:00+09:00`);
      const blockEnd = Date.parse(`${slot.date}T${slot.end}:00+09:00`) + bufferMinutes * 60_000;
      const reserved = unassigned.filter(
        (b) => Date.parse(b.starts_at) < blockEnd && Date.parse(b.block_ends_at) > start,
      ).length;
      return count > reserved;
    })
    .map(({ slot }) => slot);
}

export interface AssignmentCandidate {
  staffId: string;
  /** 当日 (JST) の requested/confirmed 件数。少ない順に優先する。 */
  dayBookingCount: number;
}

/**
 * 候補を仕様の優先順位で並べる。純関数なので単体テストしやすい。
 */
export function orderAssignmentCandidates(
  candidates: AssignmentCandidate[],
): string[] {
  return [...candidates]
    .sort((a, b) =>
      a.dayBookingCount !== b.dayBookingCount
        ? a.dayBookingCount - b.dayBookingCount
        : a.staffId.localeCompare(b.staffId),
    )
    .map((c) => c.staffId);
}

/**
 * 指定日 (JST) の予約件数をスタッフ別に数える。
 * cancelled / rejected / expired は枠を占有しないので除外する。
 */
export async function countBookingsByStaffForDate(
  db: D1Database,
  staffIds: string[],
  jstDate: string,
): Promise<Map<string, number>> {
  const out = new Map<string, number>(staffIds.map((id) => [id, 0]));
  if (staffIds.length === 0) return out;
  // starts_at は UTC 保存。JST の 1 日を UTC の範囲に直して比較すると
  // (staff_id, status, starts_at) の index が日付まで効く。
  const dayStart = new Date(`${jstDate}T00:00:00+09:00`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60_000);
  const rows = await db
    .prepare(
      `SELECT staff_id, COUNT(*) AS n
         FROM bookings
        WHERE staff_id IN (SELECT value FROM json_each(?))
          AND status IN ('requested','confirmed')
          AND starts_at >= ?
          AND starts_at < ?
        GROUP BY staff_id`,
    )
    .bind(JSON.stringify(staffIds), dayStart.toISOString(), dayEnd.toISOString())
    .all<{ staff_id: string; n: number }>();
  for (const r of rows.results) out.set(r.staff_id, r.n);
  return out;
}

/**
 * 指定の時刻に予約を受けられるスタッフを優先順に返す (staffIds が空なら受付不可)。
 * freeStaffIds はその時刻に空いている実スタッフ全員で、確保時の人数判定に使う。
 */
export async function findAssignableStaff(
  db: D1Database,
  availability: Pick<SalonAvailability, 'by_staff' | 'pool'>,
  date: string,
  start: string,
): Promise<{ staffIds: string[]; freeStaffIds: string[] }> {
  const hasSlot = (entry: AvailabilityByStaff) =>
    entry.slots.some((slot) => slot.date === date && slot.start === start);
  const own = availability.by_staff[0];
  if (!own || !hasSlot(own)) return { staffIds: [], freeStaffIds: [] };
  const { pool } = availability;
  if (!pool) return { staffIds: [own.staff_id], freeStaffIds: [] };
  const free = pool.assignable.filter(hasSlot).map((e) => e.staff_id);
  if (!pool.optionalStaffIds.includes(own.staff_id)) {
    return { staffIds: [own.staff_id], freeStaffIds: free };
  }
  const counts = await countBookingsByStaffForDate(db, free, date);
  return {
    staffIds: orderAssignmentCandidates(
      free.map((staffId) => ({ staffId, dayBookingCount: counts.get(staffId) ?? 0 })),
    ),
    freeStaffIds: free,
  };
}

/**
 * 予約の INSERT に足す条件。指名なし枠の行に直接入っている予約がある時刻は、
 * 空いている実スタッフがその件数を上回るときだけ確保する (同時実行でも 1 文で判定する)。
 */
export function poolCapacityGuard(
  pool: SalonAvailability['pool'],
  freeStaffIds: string[],
  startsAt: Date,
  blockEndsAt: Date,
): { sql: string; params: Array<string | number> } {
  if (!pool) return { sql: '', params: [] };
  const overlapping = `staff_id IN (SELECT value FROM json_each(?))
               AND status IN ('requested','confirmed')
               AND starts_at < ?
               AND block_ends_at > ?`;
  const range = [blockEndsAt.toISOString(), startsAt.toISOString()];
  return {
    sql: `
          AND (SELECT COUNT(DISTINCT staff_id) FROM bookings WHERE ${overlapping})
            + (SELECT COUNT(*) FROM bookings WHERE ${overlapping}) < ?`,
    params: [
      JSON.stringify(freeStaffIds), ...range,
      JSON.stringify(pool.optionalStaffIds), ...range,
      freeStaffIds.length,
    ],
  };
}

/**
 * 候補を順に試し、最初に予約を確保できたスタッフを返す。表示時に空いていても
 * 確定までに他の予約が入り得るため、競合したら次の候補へ進む。
 */
export async function claimFirstFreeStaff(
  staffIds: string[],
  tryClaim: (staffId: string) => Promise<boolean>,
): Promise<string | null> {
  for (const staffId of staffIds) {
    if (await tryClaim(staffId)) return staffId;
  }
  return null;
}
