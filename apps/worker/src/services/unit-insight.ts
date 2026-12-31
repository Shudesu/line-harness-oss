import { toJstString } from '@line-crm/db'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * `from` / `to` (yyyyMMdd, JST) for GET /v2/bot/insight/message/event/aggregation.
 *
 * `sentAt` is when the send finished, so messages may have gone out on earlier
 * days. LINE keeps updating a message for 14 days, and accepts at most 30 days
 * between `from` and `to`. Each broadcast has its own unit name by default.
 */
export function unitInsightPeriod(sentAt: string): { from: string; to: string } {
  const sent = Date.parse(`${sentAt.slice(0, 10)}T00:00:00Z`)
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '')
  const from = day(sent - 7 * DAY_MS)
  const today = toJstString(new Date()).slice(0, 10).replace(/-/g, '')
  const last = day(sent + 14 * DAY_MS)
  return { from, to: last < today ? last : today }
}

/**
 * Status to store after a manual fetch. The scheduled fetch only takes `pending`
 * rows, 3 days after the send. LINE may have no figures before that, so an
 * earlier manual fetch must not take the broadcast out of the schedule.
 */
export function manualInsightStatus(sentAt: string): 'pending' | 'ready' {
  return Date.now() - Date.parse(sentAt) < 3 * DAY_MS ? 'pending' : 'ready'
}

/** Totals for the whole message. Per-bubble entries in `messages` have no click count. */
export function unitInsightTotals(response: Record<string, unknown>) {
  const overview = (response.overview ?? {}) as Record<string, unknown>
  return {
    uniqueImpression: (overview.uniqueImpression as number) ?? null,
    uniqueClick: (overview.uniqueClick as number) ?? null,
    uniqueMediaPlayed: (overview.uniqueMediaPlayed as number) ?? null,
  }
}
