'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Badge } from '@cloudflare/kumo/components/badge'
import { LayerCard } from '@cloudflare/kumo/components/layer-card'
import {
  nextSetupStep, setupSteps, shouldShowSetupChecklist, setupChecklistKey, SETUP_CHECKLIST_DISMISS_KEY,
  type SetupEvidence, type SetupStep, type SetupStepId,
} from '@/lib/setup-checklist'
import { getApiBase } from '@/lib/api-base'

// next/link を使う（Cloud の配信では管理画面が /console 配下にあり、素の <a href> では辿れない）。
const LINK_BASE = 'mt-3 inline-flex items-center rounded-lg px-3.5 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2'
const PRIMARY_LINK = `${LINK_BASE} bg-kumo-brand text-kumo-inverse hover:bg-kumo-brand-hover`
const SECONDARY_LINK = `${LINK_BASE} border border-kumo-line text-kumo-default hover:bg-kumo-tint`

const TITLE: Record<SetupStepId, string> = {
  connect: 'LINE公式アカウントを接続する',
  friend: '自分のLINEで友だち追加して、届くか確かめる',
  automation: '自動返信を1つ作る',
  send: '最初の配信を送る',
}

function evidenceText(step: SetupStep, evidence: SetupEvidence): string {
  if (step.id === 'connect') return `${evidence.accounts ?? 0}件のアカウントを接続済み`
  if (step.id === 'friend') return `友だち ${(evidence.friends ?? 0).toLocaleString('ja-JP')}人`
  if (step.id === 'automation') return `自動返信 ${evidence.autoReplyRules ?? 0}件・シナリオ ${evidence.scenarios ?? 0}件`
  return `送信済みの配信 ${evidence.broadcastsSent ?? 0}件`
}

/** 開いている1段の中身: 説明と、押すボタンを1つだけ。 */
function NextStepBody({ step }: { step: SetupStep }) {
  if (step.state === 'unknown') {
    return (
      <>
        <p className="text-sm leading-7 text-kumo-default">状況を読み込めませんでした。画面を再読み込みすると表示されます。続く場合は、下のページで直接ご確認ください。</p>
        <Link href={{ connect: '/accounts', friend: '/friends', automation: '/auto-replies', send: '/broadcasts' }[step.id]} className={SECONDARY_LINK}>
          確認するページを開く
        </Link>
      </>
    )
  }
  if (step.id === 'connect') {
    return (
      <>
        <p className="text-sm leading-7 text-kumo-default">まだLINE公式アカウントが接続されていません。「LINEアカウント」で、LINE Developers のチャネルID・チャネルシークレット・チャネルアクセストークンを登録します。</p>
        <Link href="/accounts" className={PRIMARY_LINK}>LINEアカウントを接続する</Link>
      </>
    )
  }
  if (step.id === 'friend') {
    return (
      <>
        <p className="text-sm leading-7 text-kumo-default">LINE公式アカウントを、自分のLINEで友だち追加してください。数秒後に「友だち管理」へ自分が表示されれば、LINEがこの管理画面に届いています。</p>
        <Link href="/friends" className={PRIMARY_LINK}>友だち管理で確認する</Link>
        <p className="mt-3 text-xs leading-6 text-kumo-subtle">表示されないときは、LINE Official Account Manager の「設定」→「応答設定」で Webhook がオンになっているか確認してください。Webhook URL は「LINEアカウント」の設定用URLに表示されています。</p>
      </>
    )
  }
  if (step.id === 'automation') {
    return (
      <>
        <p className="text-sm leading-7 text-kumo-default">「自動返信ルール」で、キーワード（例: 料金）と返信文を1つ登録します。登録しただけでは誰にも送信されません。登録後、そのキーワードを自分のLINEから送ると返信を確かめられます。</p>
        <Link href="/auto-replies" className={PRIMARY_LINK}>自動返信ルールを作る</Link>
      </>
    )
  }
  return (
    <>
      <p className="text-sm leading-7 text-kumo-default">「一斉配信」から最初の1通を送ります。配信は対象の友だち全員に届くため、宛先と内容を確認してから送信してください。</p>
      <Link href="/broadcasts" className={PRIMARY_LINK}>一斉配信を作る</Link>
    </>
  )
}

/**
 * ダッシュボード最上部の案内。未完了の先頭の1段だけを開き、済んだ段は件数つきで畳む。
 * 全部済んだら表示しない（使い始めた利用者の画面を塞がない）。
 */
export default function SetupChecklist({ evidence, countsKnown = true }: {
  evidence: SetupEvidence
  /** false: 接続以外の段は「以前に完了を確認済み」で、件数は読んでいない（件数を作って見せない）。 */
  countsKnown?: boolean
}) {
  const [dismissed, setDismissed] = useState(false)
  useEffect(() => {
    try { setDismissed(localStorage.getItem(setupChecklistKey(SETUP_CHECKLIST_DISMISS_KEY, getApiBase())) === '1') } catch { /* storage unavailable */ }
  }, [])
  const steps = setupSteps(evidence)
  const next = nextSetupStep(steps)
  if (!next || !shouldShowSetupChecklist(steps, dismissed)) return null
  const done = steps.filter((step) => step.state === 'done').length
  const dismiss = () => {
    setDismissed(true)
    try { localStorage.setItem(setupChecklistKey(SETUP_CHECKLIST_DISMISS_KEY, getApiBase()), '1') } catch { /* storage unavailable */ }
  }
  return (
    <LayerCard className="mb-6 p-5" aria-label="はじめての設定">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-kumo-default">はじめての設定</h2>
          <p className="mt-1 text-sm text-kumo-subtle">上から順に1つずつ進めます。いまやることは1つだけです。</p>
        </div>
        <span className="font-mono text-sm tabular-nums text-kumo-subtle" aria-label={`${steps.length}ステップ中${done}ステップ完了`}>{done} / {steps.length}</span>
      </div>
      <ol className="grid gap-2">
        {steps.map((step, index) => {
          const current = next.id === step.id
          return (
            <li
              key={step.id}
              aria-current={current ? 'step' : undefined}
              className={`flex items-start gap-3 rounded-lg border p-3 ${current ? 'border-kumo-brand p-4' : 'border-kumo-line'} ${!current && step.state !== 'done' ? 'opacity-60' : ''}`}
            >
              <span aria-hidden="true" className="flex h-6 w-6 flex-none items-center justify-center rounded-full border border-kumo-line font-mono text-xs text-kumo-subtle">
                {step.state === 'done' ? '✓' : index + 1}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className={current ? 'text-[15px] text-kumo-default' : 'text-sm text-kumo-default'}>{TITLE[step.id]}</strong>
                  {step.state === 'done' ? <Badge variant="success">完了</Badge> : current ? <Badge variant="primary">次にやること</Badge> : null}
                </div>
                {step.state === 'done' && (countsKnown || step.id === 'connect') ? <p className="mt-0.5 text-xs text-kumo-subtle">{evidenceText(step, evidence)}</p> : null}
                {current ? <div className="mt-2 max-w-[62ch]"><NextStepBody step={step} /></div> : null}
              </div>
            </li>
          )
        })}
      </ol>
      {next.id === 'connect' && next.state === 'todo' ? null : (
        <div className="mt-3 text-right">
          <button type="button" onClick={dismiss} className="text-xs text-kumo-subtle underline underline-offset-2 hover:text-kumo-default">この案内を閉じる</button>
        </div>
      )}
    </LayerCard>
  )
}
