/**
 * 個別チャットの「友だち詳細」に表示するメタ情報・タグの設定。
 * Worker の `GET/PUT /api/account-settings/chat-friend-info` と同じ形。
 * 表示を整えるための設定で、非表示にした値も友だち API・友だち管理画面からは見える。
 */
export interface ChatFriendInfoSettings {
  /** 'all' はすべて表示 (既定)、'selected' は metadataFields の項目だけを並び順どおりに表示 */
  metadataMode: 'all' | 'selected'
  metadataFields: Array<{ key: string; label: string }>
  /** 'selected' のとき、値が無い項目も「未入力」として表示する */
  showEmptyMetadata: boolean
  /** 'all' はすべて表示 (既定)、'selected' は tagIds のタグだけを表示 */
  tagMode: 'all' | 'selected'
  tagIds: string[]
}

/** Worker の上限と同じ値。保存前に画面側でも止める。 */
export const CHAT_FRIEND_INFO_LIMITS = {
  metadataFields: 50,
  metadataKeyLength: 100,
  metadataLabelLength: 50,
} as const

/** 設定が無いときの表示 (この設定ができる前と同じく、すべて表示する) */
export function defaultChatFriendInfoSettings(): ChatFriendInfoSettings {
  return { metadataMode: 'all', metadataFields: [], showEmptyMetadata: false, tagMode: 'all', tagIds: [] }
}

export interface FriendMetadataRow {
  key: string
  label: string
  value: unknown
  /** 値が無い (未設定・null・空文字) */
  empty: boolean
}

/** 未入力とみなす値。0 や false は値として表示する。 */
export function isEmptyMetadataValue(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
}

/**
 * 友だちのメタ情報から、設定に従って表示する行を選ぶ。
 * hiddenCount は、値があるのに設定で表示しなかった項目の数 (「ほか N 項目」の表示用)。
 */
export function selectFriendMetadata(
  metadata: Record<string, unknown>,
  settings: ChatFriendInfoSettings,
): { rows: FriendMetadataRow[]; hiddenCount: number } {
  if (settings.metadataMode === 'all') {
    return {
      rows: Object.entries(metadata).map(([key, value]) => ({ key, label: key, value, empty: isEmptyMetadataValue(value) })),
      hiddenCount: 0,
    }
  }
  const rows: FriendMetadataRow[] = []
  for (const field of settings.metadataFields) {
    const value = Object.prototype.hasOwnProperty.call(metadata, field.key) ? metadata[field.key] : undefined
    const empty = isEmptyMetadataValue(value)
    if (empty && !settings.showEmptyMetadata) continue
    rows.push({ key: field.key, label: field.label || field.key, value, empty })
  }
  const selected = new Set(settings.metadataFields.map((field) => field.key))
  const hiddenCount = Object.entries(metadata)
    .filter(([key, value]) => !selected.has(key) && !isEmptyMetadataValue(value))
    .length
  return { rows, hiddenCount }
}

/**
 * 友だちのタグから、設定に従って表示するタグを選ぶ (並びは友だちのタグの順のまま)。
 * hiddenCount は設定で表示しなかったタグの数。
 */
export function selectFriendTags<T extends { id: string }>(
  tags: T[],
  settings: ChatFriendInfoSettings,
): { tags: T[]; hiddenCount: number } {
  if (settings.tagMode === 'all') return { tags, hiddenCount: 0 }
  const selected = new Set(settings.tagIds)
  const visible = tags.filter((tag) => selected.has(tag.id))
  return { tags: visible, hiddenCount: tags.length - visible.length }
}

/** 表示項目の候補 — 友だちのメタ情報のキーのうち、まだ選んでいないもの */
export function suggestMetadataKeys(
  metadata: Record<string, unknown> | null | undefined,
  fields: ChatFriendInfoSettings['metadataFields'],
): string[] {
  if (!metadata) return []
  const selected = new Set(fields.map((field) => field.key))
  return Object.keys(metadata).filter((key) => !selected.has(key))
}

/** 表示項目を1つ上 (-1) / 下 (+1) へ動かす。端を越える移動はそのまま返す。 */
export function moveMetadataField<T>(fields: T[], index: number, offset: -1 | 1): T[] {
  const target = index + offset
  if (index < 0 || index >= fields.length || target < 0 || target >= fields.length) return fields
  const next = [...fields]
  ;[next[index], next[target]] = [next[target], next[index]]
  return next
}

/**
 * 表示項目にキーを足す。前後の空白は除き、空・重複・長すぎるキーや上限超えは
 * 足さずに理由を返す (Worker の検証と同じ条件)。
 */
export function addMetadataField(
  fields: ChatFriendInfoSettings['metadataFields'],
  rawKey: string,
): { fields: ChatFriendInfoSettings['metadataFields']; error: string | null } {
  const key = rawKey.trim()
  if (!key) return { fields, error: 'キーを入力してください' }
  if (key.length > CHAT_FRIEND_INFO_LIMITS.metadataKeyLength) {
    return { fields, error: `キーは${CHAT_FRIEND_INFO_LIMITS.metadataKeyLength}文字以内で入力してください` }
  }
  if (fields.some((field) => field.key === key)) return { fields, error: `「${key}」は追加済みです` }
  if (fields.length >= CHAT_FRIEND_INFO_LIMITS.metadataFields) {
    return { fields, error: `表示項目は${CHAT_FRIEND_INFO_LIMITS.metadataFields}件までです` }
  }
  return { fields: [...fields, { key, label: '' }], error: null }
}
