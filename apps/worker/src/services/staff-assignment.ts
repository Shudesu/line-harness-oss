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
  getAvailability,
  type CalendarSyncState,
  type GetAvailabilityParams,
} from './availability.js';
import type { AvailabilityByStaff } from './booking-types.js';

export interface SalonAvailability {
  by_staff: AvailabilityByStaff[];
  calendar_sync: CalendarSyncState[];
  /** 指名なし枠を指定した場合のみ: 割当先になれる実スタッフごとの空き枠。 */
  assignable?: AvailabilityByStaff[];
}

export async function getSalonAvailability(
  db: D1Database,
  params: GetAvailabilityParams,
): Promise<SalonAvailability> {
  const offered = await db
    .prepare(
      `SELECT s.id, s.display_name, s.is_designation_optional
         FROM staff s
         INNER JOIN staff_menus sm ON sm.staff_id = s.id AND sm.menu_id = ?2 AND sm.is_offered = 1
        WHERE s.line_account_id = ?1 AND s.is_active = 1 AND s.deleted_at IS NULL
        ORDER BY s.is_designation_optional DESC, s.sort_order ASC`,
    )
    .bind(params.lineAccountId, params.menuId)
    .all<{ id: string; display_name: string; is_designation_optional: number }>();
  const optional = offered.results.filter(
    (s) => s.is_designation_optional && (!params.staffId || s.id === params.staffId),
  );
  const hasRealStaff = offered.results.some((s) => !s.is_designation_optional);
  if (optional.length === 0 || !hasRealStaff) return getAvailability(db, params);

  if (!params.staffId) {
    // 一覧取得: 指名なし枠の行だけを和集合に差し替える。
    const all = await getAvailability(db, params);
    for (const opt of optional) {
      const pooled = await getSalonAvailability(db, { ...params, staffId: opt.id });
      all.by_staff = all.by_staff.map((e) => (e.staff_id === opt.id ? pooled.by_staff[0] : e));
      all.calendar_sync = all.calendar_sync.map((e) =>
        e.staff_id === opt.id ? pooled.calendar_sync[0] : e,
      );
    }
    return all;
  }

  const [opt] = optional;
  // 価格と同じく所要時間も、顧客が選んだ指名なし枠の提示値に揃える。
  const real = await getAvailability(db, {
    ...params,
    staffId: undefined,
    durationStaffId: opt.id,
    realStaffOnly: true,
  });
  const slots = new Map<string, AvailabilityByStaff['slots'][number]>();
  for (const entry of real.by_staff) {
    for (const slot of entry.slots) slots.set(`${slot.date} ${slot.start}`, slot);
  }
  // 空き枠がなく、かつ Google カレンダーを読めなかったスタッフがいるときは
  // 「満席」ではなく「確認できない」と伝える。
  const unavailable = slots.size === 0 && real.calendar_sync.some((s) => !s.ok);
  return {
    by_staff: [{
      staff_id: opt.id,
      display_name: opt.display_name,
      slots: [...slots.keys()].sort().map((key) => slots.get(key)!),
      has_working_hours: real.by_staff.some((e) => e.has_working_hours),
    }],
    calendar_sync: [{
      staff_id: opt.id,
      configured: real.calendar_sync.some((s) => s.configured),
      ok: !unavailable,
      ...(unavailable ? { error: 'unavailable' as const } : {}),
    }],
    assignable: real.by_staff,
  };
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
  const placeholders = staffIds.map(() => '?').join(',');
  // starts_at は UTC 保存。JST の 1 日を UTC の範囲に直して比較すると
  // (staff_id, status, starts_at) の index が日付まで効く。
  const dayStart = new Date(`${jstDate}T00:00:00+09:00`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60_000);
  const rows = await db
    .prepare(
      `SELECT staff_id, COUNT(*) AS n
         FROM bookings
        WHERE staff_id IN (${placeholders})
          AND status IN ('requested','confirmed')
          AND starts_at >= ?
          AND starts_at < ?
        GROUP BY staff_id`,
    )
    .bind(...staffIds, dayStart.toISOString(), dayEnd.toISOString())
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
  if (!availability.assignable) {
    const own = availability.by_staff[0];
    return own && hasSlot(own) ? [own.staff_id] : [];
  }
  const free = availability.assignable.filter(hasSlot).map((e) => e.staff_id);
  const counts = await countBookingsByStaffForDate(db, free, date);
  return orderAssignmentCandidates(
    free.map((staffId) => ({ staffId, dayBookingCount: counts.get(staffId) ?? 0 })),
  );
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
