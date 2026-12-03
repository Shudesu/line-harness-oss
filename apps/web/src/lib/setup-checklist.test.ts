import { describe, expect, it } from 'vitest'
import {
  completedEvidence, countOwnAutoReplies, countSentBroadcasts, needsAutoReplyLookup, claimConnectRedirect, nextSetupStep, setupSteps, setupChecklistKey, shouldShowSetupChecklist,
  type SetupEvidence,
} from './setup-checklist'

const zero: SetupEvidence = { accounts: 0, friends: 0, autoReplyRules: 0, scenarios: 0, broadcastsSent: 0 }
const next = (evidence: SetupEvidence) => nextSetupStep(setupSteps(evidence))?.id ?? null
const states = (evidence: SetupEvidence) => setupSteps(evidence).map((step) => step.state)

describe('setup checklist', () => {
  it('未完了の先頭の段が「次にやること」になる', () => {
    expect(next(zero)).toBe('connect')
    expect(next({ ...zero, accounts: 1 })).toBe('friend')
    expect(next({ ...zero, accounts: 1, friends: 3 })).toBe('automation')
    expect(next({ ...zero, accounts: 1, friends: 3, autoReplyRules: 1 })).toBe('send')
    expect(next({ ...zero, accounts: 1, friends: 3, scenarios: 2 })).toBe('send')
    expect(next({ ...zero, accounts: 1, friends: 3, scenarios: 2, broadcastsSent: 1 })).toBeNull()
  })

  it('後ろの段の証拠があっても前の段は飛ばさない', () => {
    expect(next({ ...zero, accounts: 1, friends: 1, broadcastsSent: 5 })).toBe('automation')
    expect(next({ ...zero, accounts: 1, autoReplyRules: 1, broadcastsSent: 5 })).toBe('friend')
  })

  it('読めなかった値は unknown。0（まだ）と区別する', () => {
    expect(states({ accounts: null, friends: null, autoReplyRules: null, scenarios: null, broadcastsSent: null }))
      .toEqual(['unknown', 'unknown', 'unknown', 'unknown'])
    expect(states(zero)).toEqual(['todo', 'todo', 'todo', 'todo'])
    expect(states({ ...zero, autoReplyRules: 0, scenarios: null })[2]).toBe('unknown')
    expect(states({ ...zero, autoReplyRules: null, scenarios: 1 })[2]).toBe('done')
  })

  it('開通時に入る builtin ルール・無効なルール・下書きの配信は数えない', () => {
    expect(countOwnAutoReplies([
      { id: 'builtin-mileage-wallet-keyword', isActive: true }, { id: 'r1', isActive: true }, { id: 'r2', isActive: false },
    ])).toBe(1)
    expect(countSentBroadcasts([
      { status: 'draft', successCount: 0 }, { status: 'scheduled', successCount: 0 }, { status: 'sending', successCount: 3 },
      { status: 'sent', successCount: 12 },
    ])).toBe(1)
  })

  it('全員に失敗した配信（sent だが受理 0 通）は「送った」に数えない', () => {
    expect(countSentBroadcasts([{ status: 'sent', successCount: 0 }, { status: 'sent' }, { status: 'sent', successCount: null }])).toBe(0)
    expect(next({ ...zero, accounts: 1, friends: 1, autoReplyRules: 1, broadcastsSent: countSentBroadcasts([{ status: 'sent', successCount: 0 }]) })).toBe('send')
  })

  it('完了済みの環境は接続だけを見直す: 接続が外れたら閉じていても「接続する」を出す', () => {
    expect(nextSetupStep(setupSteps(completedEvidence(2)))).toBeNull()
    const disconnected = setupSteps(completedEvidence(0))
    expect(nextSetupStep(disconnected)).toEqual({ id: 'connect', state: 'todo' })
    expect(shouldShowSetupChecklist(disconnected, true)).toBe(true)
    // 一覧を読めなかっただけのときは、未接続とは言わない
    const unread = setupSteps(completedEvidence(null))
    expect(nextSetupStep(unread)).toEqual({ id: 'connect', state: 'unknown' })
    expect(shouldShowSetupChecklist(unread, true)).toBe(false)
  })

  it('自動返信の一覧は、段の判定が変わるときだけ読む', () => {
    expect(needsAutoReplyLookup({ accounts: 1, friends: 3, scenarios: 0 })).toBe(true)
    expect(needsAutoReplyLookup({ accounts: 1, friends: 3, scenarios: 2 })).toBe(false) // シナリオだけで完了
    expect(needsAutoReplyLookup({ accounts: 1, friends: 0, scenarios: 0 })).toBe(false) // まだ前の段
    expect(needsAutoReplyLookup({ accounts: 0, friends: 3, scenarios: 0 })).toBe(false)
    expect(needsAutoReplyLookup({ accounts: null, friends: null, scenarios: null })).toBe(false)
  })

  it('全部済んだら出さない。閉じた案内は出さないが、接続が無いときは閉じていても出す', () => {
    const done = setupSteps({ accounts: 1, friends: 1, autoReplyRules: 1, scenarios: 0, broadcastsSent: 1 })
    expect(shouldShowSetupChecklist(done, false)).toBe(false)
    const midway = setupSteps({ ...zero, accounts: 1 })
    expect(shouldShowSetupChecklist(midway, false)).toBe(true)
    expect(shouldShowSetupChecklist(midway, true)).toBe(false)
    expect(shouldShowSetupChecklist(setupSteps(zero), true)).toBe(true)
    // 接続状況が読めないだけのときは、閉じた案内を無理に出し直さない
    expect(shouldShowSetupChecklist(setupSteps({ ...zero, accounts: null }), true)).toBe(false)
  })

  it('完了と閉じた印は接続先の Worker ごとに分かれる', () => {
    const a = setupChecklistKey('lh_setup_checklist_done', 'https://a.example.workers.dev')
    const b = setupChecklistKey('lh_setup_checklist_done', 'https://b.example.workers.dev')
    expect(a).not.toBe(b)
  })

  it('接続画面への自動移動は1回だけ。記録できないときは移動しない', () => {
    const saved = new Map<string, string>()
    const storage = () => ({ getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) })
    expect(claimConnectRedirect(storage, 'k')).toBe(true)
    expect(claimConnectRedirect(storage, 'k')).toBe(false)
    expect(claimConnectRedirect(() => { throw new Error('blocked') }, 'k')).toBe(false)
  })
})
