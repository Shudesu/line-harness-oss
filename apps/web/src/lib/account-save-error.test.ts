import { describe, expect, it } from 'vitest'
import { ApiError } from './api'
import { accountSaveFailure, SAVE_RETRY_WAIT_SECONDS } from './account-save-error'

describe('accountSaveFailure', () => {
  it('サーバーエラーは「待ってから1回だけ」を最初に出し、ボタンを止める', () => {
    const r = accountSaveFailure(new ApiError(500, 'Internal server error'))
    expect(r.message.startsWith(`${SAVE_RETRY_WAIT_SECONDS}秒待って`)).toBe(true)
    expect(r.message).not.toContain('Internal')
    expect(r.waitSeconds).toBe(SAVE_RETRY_WAIT_SECONDS)
  })
  it('入力の間違い（4xx）は直し方の案内をそのまま出し、待たせない', () => {
    const r = accountSaveFailure(new ApiError(400, 'loginChannelSecret must be provided when loginChannelId is set'))
    expect(r.message).toContain('入力内容を確認')
    expect(r.waitSeconds).toBe(0)
  })
  it('通信失敗は電波の確認を案内する', () => {
    expect(accountSaveFailure(new TypeError('Failed to fetch')).message).toContain('電波')
  })
})
