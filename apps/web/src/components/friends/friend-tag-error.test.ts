import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api'
import { friendTagFailure } from './friend-tag-error'

describe('friendTagFailure', () => {
  it('404 は一覧を読み直し、見つからない旨と次にやることを伝える', () => {
    const f = friendTagFailure(new ApiError(404, 'Friend not found'), '追加')
    expect(f.shouldRefresh).toBe(true)
    expect(f.message).toContain('一覧を更新しました')
  })
  it('409 も読み直す', () => {
    expect(friendTagFailure(new ApiError(409), '削除').shouldRefresh).toBe(true)
  })
  it('429 はサーバーの案内（1分待つ）をそのまま見せ、読み直さない', () => {
    const f = friendTagFailure(new ApiError(429), '追加')
    expect(f.shouldRefresh).toBe(false)
    expect(f.message).toContain('タグを追加できませんでした')
    expect(f.message).toContain('1分ほど待って')
  })
  it('通信エラーは通信確認を案内する', () => {
    const f = friendTagFailure(new TypeError('Failed to fetch'), '削除')
    expect(f.shouldRefresh).toBe(false)
    expect(f.message).toContain('通信を確認')
  })
})
