'use client'

import { useState } from 'react'
import { Banner } from '@cloudflare/kumo/components/banner'
import { Button } from '@cloudflare/kumo/components/button'
import { api, ApiError } from '@/lib/api'

// 登録直後に「LINE Developers の Webhook URL を自動で設定する」ボタン。
// PUT /api/line-accounts/:id/webhook-endpoint を呼ぶ。confirm なしは 409 で止まる。すでに別の URL があるとき（確認できないときも）は、
// 上書きしてよいか確認してから confirm=true で再実行する（黙って上書きしない）。

export type WebhookAutoState =
  | { status: 'idle' }
  | { status: 'working' }
  | { status: 'confirm'; empty?: boolean }
  | { status: 'ok' }
  | { status: 'incomplete'; message: string }
  | { status: 'fail'; message: string }

export function webhookResultMessage(probe: { status?: string; warning?: string; active?: boolean | null } | undefined): string {
  if (probe?.status === 'ok') return 'Webhook を設定し、LINE からの受信テストにも成功しました。'
  if (probe?.active === false) {
    return 'Webhook URL は設定できました。あと一つ、LINE Developers の「Messaging API設定」で「Webhookの利用」をオンにしてから「もう一度確認する」を押してください。'
  }
  return probe?.warning
    ? `Webhook を設定しましたが、受信テストは成功していません：${probe.warning}`
    : 'Webhook を設定しましたが、受信テストの結果を確認できませんでした。LINE Developers で「検証」を押してください。'
}

type WebhookResponse = { success: boolean; data?: { status?: string; warning?: string; active?: boolean | null; matches?: boolean | null; endpoint?: string }; error?: string }

/**
 * confirm なしの 409 は「別の URL がある」とは限らない。読み取りで確かめて、
 * 未設定か同じ URL だと分かったときだけ true（上書きの警告を出さない。確定の操作は利用者がする）。
 */
export async function nothingToOverwrite(
  accountId: string,
  check: (id: string) => Promise<WebhookResponse>,
): Promise<boolean> {
  try {
    const res = await check(accountId)
    return res.success && (res.data?.matches === true || (res.data?.matches === false && res.data.endpoint === ''))
  } catch {
    return false
  }
}

/** 再確認は読み取りだけ。URL がほかへ変わっていたら、上書きの確認からやり直す。 */
export async function recheckWebhook(
  accountId: string,
  check: (id: string) => Promise<WebhookResponse>,
): Promise<{ state: WebhookAutoState; detail: string }> {
  const res = await check(accountId)
  if (!res.success) return { state: { status: 'incomplete', message: res.error || '確認できませんでした。もう一度お試しください。' }, detail: '' }
  if (res.data?.matches === false) return { state: { status: 'confirm' }, detail: '' }
  if (res.data?.status === 'ok') {
    const detail = 'Webhook を設定し、LINE からの受信テストにも成功しました。'
    return { state: { status: 'ok' }, detail }
  }
  return { state: { status: 'incomplete', message: webhookResultMessage(res.data) }, detail: '' }
}

export default function WebhookAutoSet({
  accountId,
  call = (id: string, confirm: boolean) => api.lineAccounts.setWebhookEndpoint(id, confirm),
  check = (id: string) => api.lineAccounts.checkWebhookEndpoint(id),
}: {
  accountId: string
  call?: (id: string, confirm: boolean) => Promise<WebhookResponse>
  check?: (id: string) => Promise<WebhookResponse>
}) {
  const [state, setState] = useState<WebhookAutoState>({ status: 'idle' })
  const [detail, setDetail] = useState('')

  async function recheck(previous: string) {
    setState({ status: 'working' })
    try {
      const result = await recheckWebhook(accountId, check)
      setDetail(result.detail)
      setState(result.state)
    } catch {
      setState({ status: 'incomplete', message: previous })
    }
  }

  async function run(confirm: boolean) {
    setState({ status: 'working' })
    try {
      const res = await call(accountId, confirm)
      if (!res.success) {
        setState({ status: 'fail', message: res.error || 'Webhook の自動設定に失敗しました。' })
        return
      }
      const message = webhookResultMessage(res.data)
      setDetail(message)
      setState(res.data?.status === 'ok' ? { status: 'ok' } : { status: 'incomplete', message })
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setState({ status: 'confirm', empty: await nothingToOverwrite(accountId, check) })
        return
      }
      if (error instanceof ApiError && error.status === 403) {
        setState({ status: 'fail', message: 'Webhook の自動設定はオーナーだけができます。オーナーに依頼するか、下の URL を LINE Developers に貼ってください。' })
        return
      }
      setState({ status: 'fail', message: 'Webhook の自動設定に失敗しました。下の URL を LINE Developers の「Messaging API設定」にある「Webhook URL」へ貼ってください。' })
    }
  }

  return (
    <div className="space-y-2" data-testid="webhook-auto-set">
      <p className="text-sm font-semibold text-kumo-strong">⑤ 完了：Webhook を自動で設定する</p>
      <p className="text-xs text-kumo-subtle">
        LINE Developers の「Messaging API設定」にある「Webhook URL」を、このシステムの URL に自動で書き換え、受信テストまで行います。
      </p>
      {state.status === 'confirm' && state.empty ? (
        <Banner
          variant="default"
          title="Webhook URL をこのシステムの URL に設定します"
          description="別の URL は登録されていません。よければ「設定する」を押してください。"
        />
      ) : state.status === 'confirm' ? (
        <Banner
          variant="alert"
          title="すでに別の Webhook URL が設定されています"
          description="上書きすると、これまでの受け口には LINE からの通知が届かなくなります。他のツールで使っていないか確認してから上書きしてください。"
        />
      ) : null}
      {state.status === 'ok' ? <Banner variant="default" title="Webhook を設定しました" description={detail} /> : null}
      {state.status === 'incomplete' ? <Banner variant="alert" title="受信の確認がまだです" description={state.message} /> : null}
      {state.status === 'fail' ? <Banner variant="error" title="自動設定を完了できませんでした" description={state.message} /> : null}
      <div className="flex gap-2">
        {state.status === 'confirm' ? (
          <Button type="button" variant="primary" onClick={() => void run(true)}>{state.empty ? '設定する' : '上書きして設定する'}</Button>
        ) : state.status === 'incomplete' ? (
          <Button type="button" variant="primary" onClick={() => void recheck(state.message)}>もう一度確認する</Button>
        ) : (
          <Button type="button" variant="secondary" loading={state.status === 'working'} disabled={state.status === 'ok'} onClick={() => void run(false)}>
            {state.status === 'fail' ? 'もう一度設定する' : 'Webhook を自動で設定する'}
          </Button>
        )}
      </div>
    </div>
  )
}
