import { describe, expect, it } from 'vitest'
import { renderToString } from 'react-dom/server'
import WebhookAutoSet, { confirmStateFor, recheckWebhook, webhookResultMessage } from './webhook-auto-set'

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
  it('409 のあと、未設定・同じ URL なら上書き警告を出さず、別の URL・読めないときは出す', async () => {
    const check = (data: { matches: boolean | null; endpoint: string }) => async () => ({ success: true, data })
    const overwrite = async (c: Parameters<typeof confirmStateFor>[1]) => confirmStateFor('a', c)
    expect(await overwrite(check({ matches: false, endpoint: '' }))).toEqual({ status: 'confirm', overwrite: false })
    expect(await overwrite(check({ matches: true, endpoint: 'https://w.example/webhook' }))).toEqual({ status: 'confirm', overwrite: false })
    expect(await overwrite(check({ matches: false, endpoint: 'https://other.example/hook' }))).toEqual({ status: 'confirm', overwrite: true })
    expect(await overwrite(check({ matches: null, endpoint: '' }))).toEqual({ status: 'confirm', overwrite: true })
    expect(await overwrite(async () => { throw new Error('offline') })).toEqual({ status: 'confirm', overwrite: true })
  })
})
