import { describe, expect, it } from 'vitest'
import { findMissingActionParam, friendlyAutomationError } from './automation-form-guidance'

describe('findMissingActionParam', () => {
  it('空のタグIDを見つける', () => {
    expect(findMissingActionParam([{ type: 'add_tag', params: { tagId: '' } }])).toContain('タグID')
    expect(findMissingActionParam([{ type: 'add_tag', params: {} }])).toContain('タグID')
  })
  it('値があれば null', () => {
    expect(findMissingActionParam([{ type: 'add_tag', params: { tagId: 't1' } }])).toBeNull()
    expect(findMissingActionParam([{ type: 'remove_rich_menu' }])).toBeNull()
  })
})

describe('friendlyAutomationError', () => {
  it('英語の必須エラーを日本語にする', () => {
    expect(friendlyAutomationError('action.tagId is required')).toContain('タグID')
  })
  it('未知のメッセージはそのまま返す', () => {
    expect(friendlyAutomationError('something else')).toBe('something else')
  })
})
