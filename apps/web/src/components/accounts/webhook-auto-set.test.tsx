import { describe, expect, it } from 'vitest'
import { renderToString } from 'react-dom/server'
import WebhookAutoSet, { nothingToOverwrite, recheckWebhook, webhookResultMessage } from './webhook-auto-set'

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
    expect(webhookResultMessage({ status: 'fail', active: false })).toContain('「Webhookの利用」をオン')
  })
  it('再確認は読み取り結果だけで判定し、URL が変わっていれば上書き確認に戻す', async () => {
    const check = (data: { status: string; matches: boolean; active?: boolean }) => async () => ({ success: true, data })
    expect((await recheckWebhook('a', check({ status: 'ok', matches: true }))).state.status).toBe('ok')
    expect((await recheckWebhook('a', check({ status: 'fail', matches: true, active: false }))).state.status).toBe('incomplete')
    expect((await recheckWebhook('a', check({ status: 'fail', matches: false }))).state.status).toBe('confirm')
  })
  it('上書きの警告を省くのは、未設定か同じ URL だと読み取れたときだけ', async () => {
    const check = (data: { matches: boolean | null; endpoint: string }) => async () => ({ success: true, data })
    expect(await nothingToOverwrite('a', check({ matches: false, endpoint: '' }))).toBe(true)
    expect(await nothingToOverwrite('a', check({ matches: true, endpoint: 'https://w.example/webhook' }))).toBe(true)
    expect(await nothingToOverwrite('a', check({ matches: false, endpoint: 'https://other.example/webhook' }))).toBe(false)
    expect(await nothingToOverwrite('a', check({ matches: null, endpoint: '' }))).toBe(false)
    expect(await nothingToOverwrite('a', async () => { throw new Error('network') })).toBe(false)
  })
})
