import { describe, expect, it } from 'vitest'
import {
  addMetadataField,
  defaultChatFriendInfoSettings,
  isEmptyMetadataValue,
  moveMetadataField,
  selectFriendMetadata,
  selectFriendTags,
  suggestMetadataKeys,
  type ChatFriendInfoSettings,
} from './chat-friend-info'

const settings = (overrides: Partial<ChatFriendInfoSettings> = {}): ChatFriendInfoSettings => ({
  ...defaultChatFriendInfoSettings(),
  ...overrides,
})

const metadata = {
  company_name: '株式会社サンプル',
  phone_number: '090-0000-0000',
  internal_memo: '社内向けのメモ',
  plan: '',
  lead_score: 0,
}

describe('selectFriendMetadata', () => {
  it('shows every key under its own name by default', () => {
    const { rows, hiddenCount } = selectFriendMetadata(metadata, settings())
    expect(rows.map((row) => [row.label, row.value])).toEqual([
      ['company_name', '株式会社サンプル'],
      ['phone_number', '090-0000-0000'],
      ['internal_memo', '社内向けのメモ'],
      ['plan', ''],
      ['lead_score', 0],
    ])
    expect(hiddenCount).toBe(0)
  })

  it('shows only the selected keys, in the configured order and with their labels', () => {
    const { rows, hiddenCount } = selectFriendMetadata(metadata, settings({
      metadataMode: 'selected',
      metadataFields: [
        { key: 'phone_number', label: '電話番号' },
        { key: 'company_name', label: '' },
      ],
    }))
    expect(rows.map((row) => [row.key, row.label, row.value])).toEqual([
      ['phone_number', '電話番号', '090-0000-0000'],
      ['company_name', 'company_name', '株式会社サンプル'],
    ])
    // internal_memo and lead_score have values but are not selected; plan is empty.
    expect(hiddenCount).toBe(2)
  })

  it('skips selected keys without a value unless empty items are shown', () => {
    const fields = [
      { key: 'plan', label: 'プラン' },
      { key: 'reservation_status', label: '予約状況' },
      { key: 'lead_score', label: 'スコア' },
    ]
    const hidden = selectFriendMetadata(metadata, settings({ metadataMode: 'selected', metadataFields: fields }))
    expect(hidden.rows.map((row) => row.key)).toEqual(['lead_score'])

    const shown = selectFriendMetadata(metadata, settings({ metadataMode: 'selected', metadataFields: fields, showEmptyMetadata: true }))
    expect(shown.rows.map((row) => [row.key, row.empty])).toEqual([
      ['plan', true],
      ['reservation_status', true],
      ['lead_score', false],
    ])
  })

  it('does not read inherited properties as metadata values', () => {
    const { rows } = selectFriendMetadata({}, settings({
      metadataMode: 'selected',
      metadataFields: [{ key: 'toString', label: '' }],
      showEmptyMetadata: true,
    }))
    expect(rows).toEqual([{ key: 'toString', label: 'toString', value: undefined, empty: true }])
  })
})

describe('isEmptyMetadataValue', () => {
  it('treats missing, null and blank strings as empty but keeps 0 and false', () => {
    expect([undefined, null, '', '  '].map(isEmptyMetadataValue)).toEqual([true, true, true, true])
    expect([0, false, 'x', {}, []].map(isEmptyMetadataValue)).toEqual([false, false, false, false, false])
  })
})

describe('selectFriendTags', () => {
  const tags = [
    { id: 't-booked', name: '無料相談予約済み' },
    { id: 't-lead', name: '見込み客' },
    { id: 't-follow', name: '要フォロー' },
  ]

  it('shows every tag by default', () => {
    expect(selectFriendTags(tags, settings())).toEqual({ tags, hiddenCount: 0 })
  })

  it('keeps only the selected tags in the friend tag order', () => {
    const result = selectFriendTags(tags, settings({ tagMode: 'selected', tagIds: ['t-follow', 't-booked', 't-deleted'] }))
    expect(result.tags.map((tag) => tag.id)).toEqual(['t-booked', 't-follow'])
    expect(result.hiddenCount).toBe(1)
  })

  it('reports every tag as hidden when none is selected', () => {
    expect(selectFriendTags(tags, settings({ tagMode: 'selected', tagIds: [] }))).toEqual({ tags: [], hiddenCount: 3 })
  })
})

describe('suggestMetadataKeys', () => {
  it('offers the friend keys that are not selected yet', () => {
    expect(suggestMetadataKeys(metadata, [{ key: 'plan', label: '' }, { key: 'company_name', label: '会社名' }]))
      .toEqual(['phone_number', 'internal_memo', 'lead_score'])
    expect(suggestMetadataKeys(null, [])).toEqual([])
  })
})

describe('moveMetadataField', () => {
  const fields = ['a', 'b', 'c']

  it('swaps a field with its neighbour', () => {
    expect(moveMetadataField(fields, 1, -1)).toEqual(['b', 'a', 'c'])
    expect(moveMetadataField(fields, 1, 1)).toEqual(['a', 'c', 'b'])
    expect(fields).toEqual(['a', 'b', 'c'])
  })

  it('leaves the order unchanged at either end', () => {
    expect(moveMetadataField(fields, 0, -1)).toBe(fields)
    expect(moveMetadataField(fields, 2, 1)).toBe(fields)
    expect(moveMetadataField(fields, 5, -1)).toBe(fields)
  })
})

describe('addMetadataField', () => {
  it('adds a trimmed key with an empty label', () => {
    expect(addMetadataField([], '  company_name ')).toEqual({ fields: [{ key: 'company_name', label: '' }], error: null })
  })

  it('refuses blank, duplicated and too long keys and the 51st field', () => {
    const existing = [{ key: 'plan', label: 'プラン' }]
    expect(addMetadataField(existing, '   ')).toEqual({ fields: existing, error: 'キーを入力してください' })
    expect(addMetadataField(existing, ' plan ')).toEqual({ fields: existing, error: '「plan」は追加済みです' })
    expect(addMetadataField(existing, 'k'.repeat(101)).error).toBe('キーは100文字以内で入力してください')

    const full = Array.from({ length: 50 }, (_, i) => ({ key: `k${i}`, label: '' }))
    expect(addMetadataField(full, 'extra')).toEqual({ fields: full, error: '表示項目は50件までです' })
  })
})
