import { describe, expect, it } from 'vitest'
import { renderToString } from 'react-dom/server'
import WebhookAutoSet, { webhookResultMessage } from './webhook-auto-set'

describe('WebhookAutoSet', () => {
  it('登録直後に「Webhook を自動で設定する」ボタンを出す（⑤完了のステップ）', () => {
    const html = renderToString(<WebhookAutoSet accountId="acc-1" call={async () => ({ success: true })} />)
    expect(html).toContain('Webhook を自動で設定する')
    expect(html).toContain('Webhook URL')
  })
  it('結果の文言: 受信テスト成功 / 未成功', () => {
    expect(webhookResultMessage({ status: 'ok' })).toContain('成功しました')
    expect(webhookResultMessage({ status: 'fail', warning: '署名が違います' })).toContain('署名が違います')
    expect(webhookResultMessage(undefined)).toContain('「検証」')
  })
})
