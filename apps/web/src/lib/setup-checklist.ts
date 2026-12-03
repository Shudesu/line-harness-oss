/**
 * はじめての設定チェックリスト（ダッシュボードで「次にやること」を1つだけ出す）。
 *
 * 段の順序は Cloud コンソールの概要ページと同じ:
 * 接続 → 友だち1人目 → 自動返信かシナリオを1つ → 実際に送る。
 * 後ろの段の証拠があっても前の段は飛ばさない。読めなかった値（null）は
 * 「まだ」と断定せず unknown のままにする。
 */
export type SetupStepId = 'connect' | 'friend' | 'automation' | 'send'
export type SetupStepState = 'done' | 'todo' | 'unknown'
export interface SetupStep { id: SetupStepId; state: SetupStepState }

export interface SetupEvidence {
  /** 有効な LINE アカウントの数 */
  accounts: number | null
  /** 友だちの数 */
  friends: number | null
  /** 本人が作った有効な自動返信ルールの数（開通時に入る builtin- は含めない） */
  autoReplyRules: number | null
  /** 有効なシナリオの数 */
  scenarios: number | null
  /** 送信済みの配信の数 */
  broadcastsSent: number | null
}

/** 1つでも証拠があれば done。「まだ」と言えるのは全部が読めて全部 0 のときだけ。 */
function reached(...values: (number | null)[]): SetupStepState {
  if (values.some((value) => value !== null && value > 0)) return 'done'
  return values.some((value) => value === null) ? 'unknown' : 'todo'
}

export function setupSteps(evidence: SetupEvidence): SetupStep[] {
  return [
    { id: 'connect', state: reached(evidence.accounts) },
    { id: 'friend', state: reached(evidence.friends) },
    { id: 'automation', state: reached(evidence.autoReplyRules, evidence.scenarios) },
    { id: 'send', state: reached(evidence.broadcastsSent) },
  ]
}

/** 最初の未完了の段。全部済んでいれば null。 */
export function nextSetupStep(steps: SetupStep[]): SetupStep | null {
  return steps.find((step) => step.state !== 'done') ?? null
}

/** 開通時に自動で入るルールは「本人が作った自動返信」に数えない。 */
export function countOwnAutoReplies(rules: { id: string; isActive: boolean }[]): number {
  return rules.filter((rule) => rule.isActive && !rule.id.startsWith('builtin-')).length
}

/** 送信済みで、かつ1通以上が受理された配信だけを数える（全員に失敗した配信も status は sent になる）。 */
export function countSentBroadcasts(broadcasts: { status: string; successCount?: number | null }[]): number {
  return broadcasts.filter((broadcast) => broadcast.status === 'sent' && (broadcast.successCount ?? 0) > 0).length
}

/**
 * 以前に4段とも完了を確認済みの環境で使う。案内用の追加読み取りはせず、
 * いまの接続状況だけを見直す（接続が外れたら「接続する」をもう一度案内する）。
 */
export function completedEvidence(accounts: number | null): SetupEvidence {
  return { accounts, friends: 1, autoReplyRules: 1, scenarios: 0, broadcastsSent: 1 }
}

/**
 * 自動返信の一覧を読む必要があるか。一覧の取得はルール×アカウントの組み合わせを返す重い読み取りなので、
 * 「自動返信を1つ作る」の段の判定がそれで変わるときだけ読む:
 * 友だちがいて（その段が次になり得る）、有効なシナリオが無い（あればそれだけで完了）とき。
 */
export function needsAutoReplyLookup(input: { accounts: number | null; friends: number | null; scenarios: number | null }): boolean {
  return (input.accounts ?? 0) > 0 && (input.friends ?? 0) > 0 && input.scenarios === 0
}

export const SETUP_CHECKLIST_DISMISS_KEY = 'lh_setup_checklist_dismissed'
/** 4段とも済んだ印。以後ダッシュボードは案内用の追加読み取りをしない。 */
export const SETUP_CHECKLIST_DONE_KEY = 'lh_setup_checklist_done'

/** 印は接続先の Worker ごとに分ける。同じ管理画面を別の Worker に向け直しても、前の環境の印を引き継がない。 */
export function setupChecklistKey(key: string, apiBase: string | undefined): string {
  return `${key}:${apiBase ?? ''}`
}

/**
 * 案内を出すか。全部済んだら出さない。本人が閉じた場合も出さないが、
 * 接続が外れている（connect が todo）ときは閉じていても出す — 何も動かない状態を隠さない。
 */
export function shouldShowSetupChecklist(steps: SetupStep[], dismissed: boolean): boolean {
  const next = nextSetupStep(steps)
  if (!next) return false
  if (next.id === 'connect' && next.state === 'todo') return true
  return !dismissed
}

export const CONNECT_REDIRECT_KEY = 'lh_connect_redirected'

/**
 * 未接続の接続画面への自動移動は、タブごとに1回だけ。環境変数だけで LINE を接続している構成は
 * 一覧が 0 件のままなので、毎回移動するとダッシュボードを開けなくなる。記録できないときは移動しない。
 */
export function claimConnectRedirect(getStorage: () => Pick<Storage, 'getItem' | 'setItem'>, key: string): boolean {
  try {
    const storage = getStorage()
    if (storage.getItem(key) === '1') return false
    storage.setItem(key, '1')
    return true
  } catch {
    return false
  }
}
