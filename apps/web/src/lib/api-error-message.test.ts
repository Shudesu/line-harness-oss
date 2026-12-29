import { describe, expect, it } from 'vitest'
import { apiErrorMessage } from './api-error-message'
import { ApiError } from './api'

describe('apiErrorMessage', () => {
  it('サーバーが書いた日本語の説明（直し方つき）はそのまま見せる', () => {
    const server = '送信元アカウントが見つからないか、無効・未設定です。アカウント設定を確認してください。'
    expect(apiErrorMessage(400, server)).toBe(server)
    expect(apiErrorMessage(500, 'LINEプラン月間クォータ不足のため送信を中止しました')).toBe('LINEプラン月間クォータ不足のため送信を中止しました')
  })

  it('内部向けの英語は状況別の案内に置き換え、原文は確認用に添える', () => {
    const message = apiErrorMessage(400, 'keyword is required')
    expect(message).toContain('入力内容を確認してください')
    expect(message).toContain('エラー 400')
    expect(message).toContain('詳細: keyword is required')
    expect(message).not.toMatch(/^API error/)
  })

  it('状況ごとに次にやることが違う', () => {
    expect(apiErrorMessage(401)).toContain('ログインし直して')
    expect(apiErrorMessage(403, 'forbidden')).toContain('権限')
    expect(apiErrorMessage(404, 'Auto-reply not found')).toContain('再読み込み')
    expect(apiErrorMessage(409)).toContain('最新の状態')
    expect(apiErrorMessage(429)).toContain('1分ほど待って')
    expect(apiErrorMessage(418)).toContain('処理を完了できませんでした')
  })

  it('5xx は内部の文言を出さず、問い合わせに要る情報を案内する', () => {
    const message = apiErrorMessage(500, 'Internal server error')
    expect(message).toContain('時間をおいて')
    expect(message).toContain('行った操作と時刻')
    expect(message).toContain('エラー 500')
    expect(message).not.toContain('Internal')
    expect(apiErrorMessage(502, 'upstream db password=abc')).not.toContain('password')
  })

  it('長い・複数行・記号だらけの応答は画面に出さない', () => {
    expect(apiErrorMessage(400, 'Error: boom\n    at handler (worker.js:1:1)')).not.toContain('worker.js')
    expect(apiErrorMessage(400, 'x'.repeat(500))).not.toContain('xxxx')
    expect(apiErrorMessage(400, { nested: true })).toContain('エラー 400')
    expect(apiErrorMessage(400, 'あ'.repeat(600)).length).toBeLessThan(410)
  })

  it('権限不足の既存の文言は変えない', () => {
    expect(apiErrorMessage(403, 'insufficient_role')).toBe('権限がありません。管理者に依頼してください。')
  })
})

describe('ApiError', () => {
  it('message は案内文、status と code は分岐用に残す', () => {
    const error = new ApiError(404, 'Broadcast not found')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('ApiError')
    expect(error.status).toBe(404)
    expect(error.code).toBe('Broadcast not found')
    expect(error.message).toContain('対象が見つかりません')
    expect(new ApiError(403, 'insufficient_role').message).toBe('権限がありません。管理者に依頼してください。')
    expect(new ApiError(500).code).toBeUndefined()
  })
})
