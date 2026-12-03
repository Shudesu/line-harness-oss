'use client'

import { useState } from 'react'
import { Banner } from '@cloudflare/kumo/components/banner'
import { Button } from '@cloudflare/kumo/components/button'
import { api, ApiError } from '@/lib/api'

// 登録直後に「LINE Developers の Webhook URL を自動で設定する」ボタン。
// PUT /api/line-accounts/:id/webhook-endpoint を呼ぶ。confirm 無しの呼び出しは常に 409 で止まる
// （未設定でも）ので、書き換えてよいか確認してから confirm=true で再実行する（黙って上書きしない）。

export type WebhookAutoState =
  | { status: 'idle' }
  | { status: 'working' }
  | { status: 'confirm' }
  | { status: 'ok' }
  | { status: 'fail'; message: string }

export function webhookResultMessage(probe: { status?: string; warning?: string } | undefined): string {
  if (probe?.status === 'ok') return 'Webhook を設定し、LINE からの受信テストにも成功しました。'
  return probe?.warning
    ? `Webhook を設定しましたが、受信テストは成功していません：${probe.warning}`
    : 'Webhook を設定しましたが、受信テストの結果を確認できませんでした。LINE Developers で「検証」を押してください。'
}

export default function WebhookAutoSet({
  accountId,
  call = (id: string, confirm: boolean) => api.lineAccounts.setWebhookEndpoint(id, confirm),
}: {
  accountId: string
  call?: (id: string, confirm: boolean) => Promise<{ success: boolean; data?: { status?: string; warning?: string }; error?: string }>
}) {
  const [state, setState] = useState<WebhookAutoState>({ status: 'idle' })
  const [detail, setDetail] = useState('')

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
      setState(res.data?.status === 'ok' ? { status: 'ok' } : { status: 'fail', message })
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setState({ status: 'confirm' })
        return
      }
      if (error instanceof ApiError && error.status === 502) {
        // サーバーの説明（書き換え自体の失敗か、書き換え後の受信テスト失敗か）をそのまま見せる
        setState({ status: 'fail', message: error.message })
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
      {state.status === 'confirm' ? (
        <Banner
          variant="alert"
          title="Webhook URL を書き換えます。よろしいですか？"
          description="すでに別の URL が設定されている場合は上書きされ、これまでの受け口には LINE からの通知が届かなくなります。他のツールで使っていないか確認してから設定してください。"
        />
      ) : null}
      {state.status === 'ok' ? <Banner variant="default" title="Webhook を設定しました" description={detail} /> : null}
      {state.status === 'fail' ? <Banner variant="error" title="自動設定を完了できませんでした" description={state.message} /> : null}
      <div className="flex gap-2">
        {state.status === 'confirm' ? (
          <Button type="button" variant="primary" onClick={() => void run(true)}>確認して設定する</Button>
        ) : (
          <Button type="button" variant="secondary" loading={state.status === 'working'} disabled={state.status === 'ok'} onClick={() => void run(false)}>
            {state.status === 'fail' ? 'もう一度設定する' : 'Webhook を自動で設定する'}
          </Button>
        )}
      </div>
    </div>
  )
}
