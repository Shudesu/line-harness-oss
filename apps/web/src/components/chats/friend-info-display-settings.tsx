'use client'

import { useEffect, useMemo, useState } from 'react'
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, XIcon } from '@phosphor-icons/react'
import { Banner } from '@cloudflare/kumo/components/banner'
import { Button } from '@cloudflare/kumo/components/button'
import { Checkbox } from '@cloudflare/kumo/components/checkbox'
import { Dialog } from '@cloudflare/kumo/components/dialog'
import { Input } from '@cloudflare/kumo/components/input'
import { Loader } from '@cloudflare/kumo/components/loader'
import { Radio } from '@cloudflare/kumo/components/radio'
import { api, ApiError } from '@/lib/api'
import {
  addMetadataField,
  CHAT_FRIEND_INFO_LIMITS,
  moveMetadataField,
  suggestMetadataKeys,
  type ChatFriendInfoSettings,
} from '@/lib/chat-friend-info'

type TagOption = { id: string; name: string }

interface Props {
  /** いま開いている友だちのメタ情報 (追加するキーの候補に使う) */
  friendMetadata: Record<string, unknown> | null
  onClose: () => void
  onSaved: (settings: ChatFriendInfoSettings) => void
}

/**
 * 個別チャットの「友だち詳細」に出すメタ情報・タグを選ぶ画面 (owner/admin 向け)。
 * 設定は全スタッフ・全 LINE アカウントの画面に共通。表示を整えるためのもので、
 * 権限の代わりではない (隠した値も友だち管理画面や API からは見える)。
 *
 * 開くたびに保存済みの設定を読み直し、読めるまでは編集・保存させない。
 * サイドバーの取得前・取得失敗時の既定値や、ほかの管理者が変えたあとの古い値を
 * 元に保存して、保存済みの設定を上書きしないため。
 */
export default function FriendInfoDisplaySettings({ friendMetadata, onClose, onSaved }: Props) {
  const [current, setCurrent] = useState<ChatFriendInfoSettings | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoadError(false)
    api.accountSettings.getChatFriendInfo().then((res) => {
      if (cancelled) return
      if (res.success) setCurrent(res.data)
      else setLoadError(true)
    }).catch(() => {
      if (!cancelled) setLoadError(true)
    })
    return () => { cancelled = true }
  }, [loadAttempt])

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !saving) onClose() }}>
      <Dialog size="lg" className="max-h-[90vh] overflow-y-auto p-6">
        <Dialog.Title className="text-lg font-semibold text-kumo-strong">チャット画面の表示設定</Dialog.Title>
        <Dialog.Description className="mt-1 text-sm text-kumo-subtle">
          「友だち詳細」に出すメタ情報とタグを選びます。全スタッフ・全LINEアカウントのチャット画面に反映されます。表示を整えるための設定で、隠した情報も友だち管理画面やAPIからは確認できます。
        </Dialog.Description>

        {current ? (
          <SettingsForm
            initial={current}
            friendMetadata={friendMetadata}
            saving={saving}
            setSaving={setSaving}
            onCancel={onClose}
            onSaved={onSaved}
          />
        ) : loadError ? (
          <>
            <Banner className="mt-5" variant="error" title="現在の設定を読み込めませんでした" description="読み込めるまで変更できません。" />
            <div className="mt-6 flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={onClose}>
                閉じる
              </Button>
              <Button type="button" variant="primary" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>
                再読み込み
              </Button>
            </div>
          </>
        ) : (
          <span className="mt-5 inline-flex items-center gap-2 text-sm text-kumo-subtle"><Loader size="sm" /> 現在の設定を読み込み中</span>
        )}
      </Dialog>
    </Dialog.Root>
  )
}

function SettingsForm({ initial, friendMetadata, saving, setSaving, onCancel, onSaved }: {
  initial: ChatFriendInfoSettings
  friendMetadata: Record<string, unknown> | null
  saving: boolean
  setSaving: (saving: boolean) => void
  onCancel: () => void
  onSaved: (settings: ChatFriendInfoSettings) => void
}) {
  const [draft, setDraft] = useState<ChatFriendInfoSettings>(initial)
  const [newKey, setNewKey] = useState('')
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [tags, setTags] = useState<TagOption[] | null>(null)
  const [tagsError, setTagsError] = useState(false)
  const [tagsAttempt, setTagsAttempt] = useState(0)
  const [tagQuery, setTagQuery] = useState('')
  const [saveError, setSaveError] = useState<string | null>(null)

  const needsTags = draft.tagMode === 'selected'
  useEffect(() => {
    if (!needsTags || tags !== null) return
    let cancelled = false
    setTagsError(false)
    api.tags.list().then((res) => {
      if (cancelled) return
      if (res.success) setTags(res.data.map((tag) => ({ id: tag.id, name: tag.name })))
      else setTagsError(true)
    }).catch(() => {
      if (!cancelled) setTagsError(true)
    })
    return () => { cancelled = true }
  }, [needsTags, tags, tagsAttempt])

  const suggestions = useMemo(
    () => suggestMetadataKeys(friendMetadata, draft.metadataFields),
    [friendMetadata, draft.metadataFields],
  )

  const visibleTags = useMemo(() => {
    const needle = tagQuery.trim().toLowerCase()
    if (!tags || !needle) return tags ?? []
    return tags.filter((tag) => tag.name.toLowerCase().includes(needle))
  }, [tags, tagQuery])

  const setFields = (metadataFields: ChatFriendInfoSettings['metadataFields']) =>
    setDraft((current) => ({ ...current, metadataFields }))

  const addKey = (key: string) => {
    const result = addMetadataField(draft.metadataFields, key)
    setFieldError(result.error)
    if (result.error) return
    setFields(result.fields)
    setNewKey('')
  }

  const toggleTag = (tagId: string, checked: boolean) =>
    setDraft((current) => ({
      ...current,
      tagIds: checked
        ? [...current.tagIds.filter((id) => id !== tagId), tagId]
        : current.tagIds.filter((id) => id !== tagId),
    }))

  const save = async () => {
    setSaving(true)
    setSaveError(null)
    // 削除済みのタグは一覧に無いので、読み込めたときは保存前に外す。
    const knownTagIds = tags ? new Set(tags.map((tag) => tag.id)) : null
    const payload: ChatFriendInfoSettings = {
      ...draft,
      tagIds: knownTagIds ? draft.tagIds.filter((id) => knownTagIds.has(id)) : draft.tagIds,
    }
    try {
      const res = await api.accountSettings.updateChatFriendInfo(payload)
      if (res.success) {
        onSaved(res.data)
      } else {
        setSaveError(res.error)
      }
    } catch (err) {
      setSaveError(err instanceof ApiError && err.status === 403
        ? 'この設定の変更には管理者以上の権限が必要です'
        : '保存に失敗しました。時間をおいてもう一度お試しください')
    } finally {
      setSaving(false)
    }
  }

  const selectedTagCount = tags
    ? tags.filter((tag) => draft.tagIds.includes(tag.id)).length
    : draft.tagIds.length

  return (
    <>
      <div className="mt-5 space-y-3">
        <Radio.Group
          legend="友だち情報（メタ情報）"
          value={draft.metadataMode}
          onValueChange={(value) => setDraft((current) => ({ ...current, metadataMode: value === 'selected' ? 'selected' : 'all' }))}
        >
          <Radio.Item value="all" label="すべて表示する" />
          <Radio.Item value="selected" label="選んだ項目だけを、この順番で表示する" />
        </Radio.Group>

        {draft.metadataMode === 'selected' && (
          <div className="space-y-3 rounded-lg border border-kumo-line p-3">
            {draft.metadataFields.length === 0 ? (
              <p className="text-xs text-kumo-subtle">表示する項目がありません。下の欄からメタ情報のキーを追加してください。</p>
            ) : (
              <ol className="space-y-2">
                {draft.metadataFields.map((field, index) => (
                  <li key={field.key} className="flex items-center gap-1.5">
                    <span className="w-32 shrink-0 truncate font-mono text-xs text-kumo-default" title={field.key}>{field.key}</span>
                    <Input
                      aria-label={`${field.key} の表示名`}
                      placeholder="表示名（空ならキーのまま）"
                      value={field.label}
                      maxLength={CHAT_FRIEND_INFO_LIMITS.metadataLabelLength}
                      onValueChange={(label) => setFields(draft.metadataFields.map((f, i) => (i === index ? { ...f, label } : f)))}
                      className="min-w-0 flex-1"
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      icon={ArrowUpIcon}
                      aria-label={`${field.key} を上へ移動`}
                      disabled={index === 0}
                      onClick={() => setFields(moveMetadataField(draft.metadataFields, index, -1))}
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      icon={ArrowDownIcon}
                      aria-label={`${field.key} を下へ移動`}
                      disabled={index === draft.metadataFields.length - 1}
                      onClick={() => setFields(moveMetadataField(draft.metadataFields, index, 1))}
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      icon={XIcon}
                      aria-label={`${field.key} を表示項目から外す`}
                      onClick={() => setFields(draft.metadataFields.filter((_, i) => i !== index))}
                    />
                  </li>
                ))}
              </ol>
            )}

            <div className="flex items-center gap-2">
              <Input
                aria-label="追加するメタ情報のキー"
                placeholder="キーを入力（例: company_name）"
                value={newKey}
                maxLength={CHAT_FRIEND_INFO_LIMITS.metadataKeyLength}
                onValueChange={(value) => { setNewKey(value); setFieldError(null) }}
                onKeyDown={(event) => {
                  // IME の変換確定の Enter では追加しない
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
                  event.preventDefault()
                  addKey(newKey)
                }}
                className="min-w-0 flex-1 font-mono"
              />
              <Button type="button" variant="secondary" icon={PlusIcon} onClick={() => addKey(newKey)}>
                追加
              </Button>
            </div>
            {fieldError && <p role="alert" className="text-xs text-kumo-danger">{fieldError}</p>}

            {suggestions.length > 0 && (
              <div>
                <p className="mb-1 text-[11px] text-kumo-subtle">この友だちのメタ情報から追加</p>
                <div className="flex flex-wrap gap-1">
                  {suggestions.map((key) => (
                    <Button key={key} type="button" size="xs" variant="secondary" className="font-mono" onClick={() => addKey(key)}>
                      {key}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            <Checkbox
              label="値が入っていない項目も「-」で表示する"
              checked={draft.showEmptyMetadata}
              onCheckedChange={(checked) => setDraft((current) => ({ ...current, showEmptyMetadata: checked === true }))}
            />
          </div>
        )}
      </div>

      <div className="mt-6 space-y-3">
        <Radio.Group
          legend="タグ"
          value={draft.tagMode}
          onValueChange={(value) => setDraft((current) => ({ ...current, tagMode: value === 'selected' ? 'selected' : 'all' }))}
        >
          <Radio.Item value="all" label="すべて表示する" />
          <Radio.Item value="selected" label="選んだタグだけを表示する" />
        </Radio.Group>

        {draft.tagMode === 'selected' && (
          <div className="rounded-lg border border-kumo-line p-3">
            {tagsError ? (
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-kumo-danger">タグを読み込めませんでした</p>
                <Button type="button" size="xs" variant="secondary" onClick={() => setTagsAttempt((attempt) => attempt + 1)}>
                  再読み込み
                </Button>
              </div>
            ) : tags === null ? (
              <span className="inline-flex items-center gap-2 text-xs text-kumo-subtle"><Loader size="sm" /> タグを読み込み中</span>
            ) : tags.length === 0 ? (
              <p className="text-xs text-kumo-subtle">タグがまだありません。タグ管理で作成してください。</p>
            ) : (
              <>
                {tags.length > 8 && (
                  <Input
                    aria-label="タグを検索"
                    placeholder="タグを検索"
                    value={tagQuery}
                    onValueChange={setTagQuery}
                    className="mb-2"
                  />
                )}
                <div className="flex max-h-48 flex-col items-start gap-1.5 overflow-y-auto">
                  {visibleTags.length === 0 && <p className="text-xs text-kumo-subtle">該当するタグがありません</p>}
                  {visibleTags.map((tag) => (
                    <Checkbox
                      key={tag.id}
                      label={tag.name}
                      checked={draft.tagIds.includes(tag.id)}
                      onCheckedChange={(checked) => toggleTag(tag.id, checked === true)}
                    />
                  ))}
                </div>
                <p className="mt-2 text-[11px] text-kumo-subtle">{selectedTagCount} 件を選択中</p>
              </>
            )}
          </div>
        )}
      </div>

      {saveError && <Banner className="mt-4" variant="error" title="保存できませんでした" description={saveError} />}

      <div className="mt-6 flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onCancel} disabled={saving}>
          キャンセル
        </Button>
        <Button type="button" variant="primary" onClick={() => void save()} loading={saving} disabled={saving}>
          保存
        </Button>
      </div>
    </>
  )
}
