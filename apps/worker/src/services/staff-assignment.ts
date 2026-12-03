// 指名なし予約の空き枠と担当スタッフ割当。
//
// 「指名なし枠」は is_designation_optional を立てた仮想スタッフ行として表現されて
// いる。受付時間も Google カレンダーも持たない指名なし枠は、サロン予約では
// 「対応できる実スタッフの誰か」を意味する: 空き枠は実スタッフの空きの和集合とし、
// 予約確定時に実スタッフ 1 名へ割り当てる。候補の並びは
//   1. その時刻に対応可能なスタッフを抽出
//   2. 当日の予約件数が少ないスタッフを優先
//   3. 同数ならスタッフ ID 順 (決定性のため)
// とする。呼び出し側は先頭から順に INSERT を試し、競合したら次の候補へ進む。
//
// 受付時間か Google カレンダーを設定した指名なし枠は、独立した 1 つの枠として
// getAvailability のまま扱う。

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
  /** まとめ方式の指名なし枠を指定した場合のみ: 割当先になれる実スタッフごとの空き枠。 */
  assignable?: AvailabilityByStaff[];
}

interface OfferedStaff {
  id: string;
  display_name: string;
  is_designation_optional: number;
  base_duration_minutes: number;
  duration_minutes: number;
  buffer_after_minutes: number;
}

type Slot = AvailabilityByStaff['slots'][number];

export async function getSalonAvailability(
  db: D1Database,
  params: GetAvailabilityParams,
): Promise<SalonAvailability> {
  const { results: offered } = await db
    .prepare(
      `SELECT s.id, s.display_name, s.is_designation_optional,
              m.duration_minutes AS base_duration_minutes,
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
  const optional = requested.filter((s) => s.is_designation_optional);
  if (optional.length === 0 || real.length === 0) return getAvailability(db, params);
  // このメニューを外した行や停止した行にも予約が残り得るので、アカウント全体から探す。
  // 割当先になるのは real (このメニューを提供する実スタッフ) だけ。
  const pooledIds = await findPooledStaffIds(db, params);
  if (!optional.some((s) => pooledIds.has(s.id))) return getAvailability(db, params);

  // スケジュール・予約・Google カレンダーは 1 回だけ読み、所要時間ごとの計算で使い回す。
  // 独立した指名なし枠の予約はその枠のものなので、まとめ方式の空き枠は減らさない。
  const schedules = await loadStaffSchedules(
    db,
    params,
    params.staffId ? real : offered,
    [...pooledIds],
  );

  const pools = new Map<number, { assignable: AvailabilityByStaff[]; slots: Slot[] }>();
  const poolFor = (s: OfferedStaff) => {
    let pool = pools.get(s.duration_minutes);
    if (!pool) {
      // 価格と同じく所要時間も、顧客が選んだ指名なし枠の提示値に揃える。
      const assignable = real.map((r) => buildStaffAvailability(r, schedules, s, params));
      pool = { assignable, slots: mergeSlots(assignable, schedules, pooledIds, s.buffer_after_minutes) };
      pools.set(s.duration_minutes, pool);
    }
    return pool;
  };

  let assignable: AvailabilityByStaff[] | undefined;
  const by_staff: AvailabilityByStaff[] = [];
  const calendarSync: CalendarSyncState[] = [];
  for (const s of requested) {
    if (!pooledIds.has(s.id)) {
      // 一覧取得で指名なし枠以外の行。所要時間は getAvailability と同じくメニュー標準。
      by_staff.push(buildStaffAvailability(
        s,
        schedules,
        { duration_minutes: s.base_duration_minutes, buffer_after_minutes: s.buffer_after_minutes },
        params,
      ));
      calendarSync.push(...schedules.calendarSync.filter((c) => c.staff_id === s.id));
      continue;
    }
    const pool = poolFor(s);
    if (params.staffId) assignable = pool.assignable;
    // 空き枠がなく、かつ Google カレンダーを読めなかったスタッフがいるときは
    // 「満席」ではなく「確認できない」と伝える。
    const realSync = schedules.calendarSync.filter((c) => real.some((r) => r.id === c.staff_id));
    const unavailable = pool.slots.length === 0 && realSync.some((c) => !c.ok);
    by_staff.push({
      staff_id: s.id,
      display_name: s.display_name,
      slots: pool.slots,
      has_working_hours: pool.assignable.some((e) => e.has_working_hours),
    });
    calendarSync.push({
      staff_id: s.id,
      configured: realSync.some((c) => c.configured),
      ok: !unavailable,
      ...(unavailable ? { error: 'unavailable' as const } : {}),
    });
  }
  return { by_staff, calendar_sync: calendarSync, ...(assignable ? { assignable } : {}) };
}

/** アカウントの指名なし枠のうち、受付時間も Google カレンダーも持たない行を返す。 */
async function findPooledStaffIds(
  db: D1Database,
  params: GetAvailabilityParams,
): Promise<Set<string>> {
  const todayJst = new Date(params.now.getTime() + 9 * 60 * 60_000).toISOString().slice(0, 10);
  const { results } = await db
    .prepare(
      `SELECT s.id
         FROM staff s
        WHERE s.line_account_id = ? AND s.is_designation_optional = 1
          AND NOT EXISTS (SELECT 1 FROM staff_availability_rules r
                           WHERE r.staff_id = s.id AND r.is_active = 1)
          AND NOT EXISTS (SELECT 1 FROM staff_shifts sh
                           WHERE sh.staff_id = s.id AND sh.work_date >= ?)
          AND NOT EXISTS (SELECT 1 FROM google_calendar_connections gc
                           WHERE gc.staff_id = s.id AND gc.is_active = 1)`,
    )
    .bind(params.lineAccountId, todayJst)
    .all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}

/**
 * 実スタッフの空き枠の和集合。指名なし枠の行に直接入っている予約が残っている時刻は、
 * 誰が対応するか決まっていないので、これまでどおり指名なしでは受け付けない。
 */
function mergeSlots(
  assignable: AvailabilityByStaff[],
  schedules: StaffSchedules,
  pooledIds: Set<string>,
  bufferMinutes: number,
): Slot[] {
  const merged = new Map<string, Slot>();
  for (const entry of assignable) {
    for (const slot of entry.slots) merged.set(`${slot.date} ${slot.start}`, slot);
  }
  const unassigned = schedules.bookings.filter((b) => pooledIds.has(b.staff_id));
  return [...merged.keys()]
    .sort()
    .map((key) => merged.get(key)!)
    .filter((slot) => {
      const start = Date.parse(`${slot.date}T${slot.start}:00+09:00`);
      const blockEnd = Date.parse(`${slot.date}T${slot.end}:00+09:00`) + bufferMinutes * 60_000;
      return !unassigned.some(
        (b) => Date.parse(b.starts_at) < blockEnd && Date.parse(b.block_ends_at) > start,
      );
    });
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
 * 指定の時刻に予約を受けられるスタッフを優先順に返す。空配列なら受付不可。
 */
export async function findAssignableStaff(
  db: D1Database,
  availability: Pick<SalonAvailability, 'by_staff' | 'assignable'>,
  date: string,
  start: string,
): Promise<string[]> {
  const hasSlot = (entry: AvailabilityByStaff) =>
    entry.slots.some((slot) => slot.date === date && slot.start === start);
  const own = availability.by_staff[0];
  if (!own || !hasSlot(own)) return [];
  if (!availability.assignable) return [own.staff_id];
  const free = availability.assignable.filter(hasSlot).map((e) => e.staff_id);
  const counts = await countBookingsByStaffForDate(db, free, date);
  return orderAssignmentCandidates(
    free.map((staffId) => ({ staffId, dayBookingCount: counts.get(staffId) ?? 0 })),
  );
}

/** 1 リクエストで INSERT を試す人数の上限。超えるほどの競合は 409 で選び直してもらう。 */
export const MAX_CLAIM_ATTEMPTS = 5;

/**
 * 候補を順に試し、最初に予約を確保できたスタッフを返す。表示時に空いていても
 * 確定までに他の予約が入り得るため、競合したら次の候補へ進む。
 */
export async function claimFirstFreeStaff(
  staffIds: string[],
  tryClaim: (staffId: string) => Promise<boolean>,
): Promise<string | null> {
  for (const staffId of staffIds.slice(0, MAX_CLAIM_ATTEMPTS)) {
    if (await tryClaim(staffId)) return staffId;
  }
  return null;
}
