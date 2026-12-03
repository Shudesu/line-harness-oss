'use client'

// 軌道の入会審査フォームの回答一覧で、その場で合否の印を付けるための部品。
// 印を付けると、印に結びついたシナリオ（面談予約の案内・合格の支払い案内・不合格のお知らせ）がすぐ始まる。
import { useState, useEffect, useCallback } from 'react'
import { fetchApi, api } from '@/lib/api'

// 入会審査フォーム（一次審査の応募フォーム）。二次審査タブと同じもの
export const APPLY_FORM_ID = '1908512a-d899-44ca-a250-782de16bf49c'

// 2026-12-03 kidou 決定：審査はフォームのみ（二次審査の面談は廃止）。
// ただしこの日時より前に応募した9人は、今までどおり 1次通過 → 面談 → 合否 で進める
const FORM_ONLY_SINCE = Date.parse('2026-12-02T00:00:00+09:00')

const TAG_NAMES = {
  passed1: '軌_1次通過',
  booked: '軌_面談予約済み',
  passed: '軌_合格',
  paid: '軌_決済済み',
  failed: '軌_不合格',
  expired: '軌_審査終了_予約期限切れ',
} as const
type TagKey = keyof typeof TAG_NAMES

/** 押せる操作ごとの、確認文に出す「本人に届くもの」 */
const ACTIONS = {
  passed1: { label: '1次通過', sends: '面談予約の案内', style: 'bg-[#06C755] text-white hover:bg-[#05b34c]' },
  passed: { label: '合格', sends: '合格のお知らせと支払いリンク', style: 'bg-[#06C755] text-white hover:bg-[#05b34c]' },
  failed: { label: '不合格', sends: '不合格のお知らせ', style: 'bg-white text-gray-600 border border-gray-300 hover:bg-gray-50' },
} as const
type ActionKey = keyof typeof ACTIONS

interface ScreeningRow { id: string; tags: Record<string, string> }

/** 印の一覧と、回答者ごとの付いている印を読み込む。軌道のアカウント以外では何もしない */
export function useScreeningStatus(accountId: string | null, enabled: boolean) {
  const [tagIdOf, setTagIdOf] = useState<Partial<Record<TagKey, string>>>({})
  const [tagsByFriend, setTagsByFriend] = useState<Map<string, Record<string, string>>>(new Map())
  const [error, setError] = useState<string | null>(null)

  const reload = useCallback(async () => {
    if (!enabled || !accountId) return
    try {
      const tagRes = await fetchApi<{ success: boolean; data: { id: string; name: string }[] }>('/api/tags')
      const idOf: Partial<Record<TagKey, string>> = {}
      for (const [key, name] of Object.entries(TAG_NAMES) as [TagKey, string][]) {
        const tag = tagRes.data.find((t) => t.name === name)
        if (tag) idOf[key] = tag.id
      }
      const ids = Object.values(idOf)
      const rowsRes = await fetchApi<{ success: boolean; data: ScreeningRow[] }>(
        `/api/screening?lineAccountId=${encodeURIComponent(accountId)}&tagIds=${ids.map(encodeURIComponent).join(',')}`,
      )
      setTagIdOf(idOf)
      setTagsByFriend(new Map(rowsRes.data.map((r) => [r.id, r.tags])))
      setError(null)
    } catch {
      setError('審査の状況を読み込めませんでした。画面を開き直してください')
    }
  }, [accountId, enabled])

  useEffect(() => { reload() }, [reload])

  return { tagIdOf, tagsByFriend, error, reload }
}

interface CellProps {
  friendId: string
  name: string
  isHighSchool: boolean
  /** 応募日時。FORM_ONLY_SINCE 以降なら面談なし（合格／不合格だけ出す） */
  submittedAt: string
  tagIdOf: Partial<Record<TagKey, string>>
  tags: Record<string, string> | undefined
  onDone: () => void
}

/** 一覧の「審査」の欄。今の段階と、次に押せるボタンを出す */
export function ScreeningCell({ friendId, name, isHighSchool, submittedAt, tagIdOf, tags, onDone }: CellProps) {
  const [busy, setBusy] = useState(false)
  const has = (k: TagKey) => !!(tagIdOf[k] && tags?.[tagIdOf[k]!])

  const run = async (key: ActionKey) => {
    const tagId = tagIdOf[key]
    if (!tagId) {
      alert(`印「${TAG_NAMES[key]}」が見つかりません。友だち管理から付けてください`)
      return
    }
    const a = ACTIONS[key]
    const lines = [
      `${name}さんを「${a.label}」にします。`,
      '',
      `すぐに本人の LINE へ「${a.sends}」が届きます。送ったあとは取り消せません。`,
    ]
    if (key === 'passed' && isHighSchool) {
      lines.push('', '※この方は「高校生以下」と答えているので、支払いリンクは学生料金になります。')
    }
    lines.push('', 'よろしいですか？')
    if (!window.confirm(lines.join('\n'))) return
    setBusy(true)
    try {
      await api.friends.addTag(friendId, tagId)
      onDone()
    } catch {
      alert('印を付けられませんでした。もう一度お試しください')
    } finally {
      setBusy(false)
    }
  }

  const badge = (text: string, tone: 'gray' | 'green' | 'amber') => {
    const cls = tone === 'green'
      ? 'bg-[#F1FBF5] text-[#06C755] border-[#CDEFD9]'
      : tone === 'amber'
        ? 'bg-amber-50 text-amber-700 border-amber-200'
        : 'bg-gray-50 text-gray-500 border-gray-200'
    return <span className={`inline-block px-2 py-0.5 rounded-full border text-[11px] whitespace-nowrap ${cls}`}>{text}</span>
  }

  const button = (key: ActionKey) => (
    <button
      key={key}
      type="button"
      disabled={busy}
      onClick={() => run(key)}
      className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap disabled:opacity-40 transition-colors ${ACTIONS[key].style}`}
    >
      {ACTIONS[key].label}
    </button>
  )

  let status: React.ReactNode = null
  let buttons: ActionKey[] = []
  if (has('failed')) status = badge('不合格', 'gray')
  else if (has('expired')) status = badge('予約期限切れ', 'gray')
  else if (has('paid')) status = badge('入会済み', 'green')
  else if (has('passed')) status = badge('合格・支払い待ち', 'green')
  else if (has('booked')) { status = badge('面談予約済み', 'amber'); buttons = ['passed', 'failed'] }
  else if (has('passed1')) { status = badge('面談予約待ち', 'amber'); buttons = ['passed', 'failed'] }
  else {
    const formOnly = !(Date.parse(submittedAt) < FORM_ONLY_SINCE)
    buttons = formOnly ? ['passed', 'failed'] : ['passed1', 'failed']
  }

  return (
    <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
      {status}
      {busy ? <span className="text-[11px] text-gray-400">送信中…</span> : buttons.map(button)}
    </div>
  )
}
