'use client'

import { useState, useEffect, useRef } from 'react'
import { SlidersHorizontalIcon } from '@phosphor-icons/react'
import { api, type MileageHistoryItem, type MileageSummary } from '@/lib/api'
import {
  defaultChatFriendInfoSettings,
  selectFriendMetadata,
  selectFriendTags,
  type ChatFriendInfoSettings,
} from '@/lib/chat-friend-info'
import { Button } from '@cloudflare/kumo/components/button'
import { InputArea } from '@cloudflare/kumo/components/input'
import ScheduledMessagesPanel from '@/components/chats/scheduled-messages-panel'
import FriendInfoDisplaySettings from '@/components/chats/friend-info-display-settings'
import { useStaffIsAdmin } from '@/hooks/use-staff-is-admin'

interface FriendDetail {
  id: string
  displayName: string | null
  pictureUrl: string | null
  isFollowing: boolean
  metadata: Record<string, unknown>
  refCode: string | null
  createdAt: string
  tags: Array<{ id: string; name: string; color: string }>
  formSubmissions: Array<{
    id: string
    formId: string
    formName: string
    fields: Array<{ name: string; label: string }>
    data: Record<string, unknown>
    createdAt: string
  }>
}

interface ChatStatusInfo {
  status: 'unread' | 'in_progress' | 'resolved' | null
  notes: string | null
}

interface Props {
  friendId: string | null
  /** 親 (ChatDetail) が持っている chat 側の情報 — status / notes */
  chatStatus?: ChatStatusInfo
  /** 担当者名 (ChatDetail で operatorId → name 変換済を渡す想定) */
  operatorName?: string | null
  /** 編集可能メモ (OAMのノート相当)。onSaveNotes が渡された時のみ編集UIを出す */
  notesValue?: string
  onNotesChange?: (value: string) => void
  onSaveNotes?: () => void
  savingNotes?: boolean
}

function formatDate(iso: string | null): string {
  if (!iso) return '-'
  const d = new Date(iso)
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const statusLabels: Record<NonNullable<ChatStatusInfo['status']>, { label: string; className: string }> = {
  unread: { label: '未対応', className: 'bg-red-100 text-red-700' },
  in_progress: { label: '対応中', className: 'bg-yellow-100 text-yellow-700' },
  resolved: { label: '解決済', className: 'bg-green-100 text-green-700' },
}

/** Render a metadata value safely as text. Objects/arrays → JSON, primitives → as-is. */
function renderValue(value: unknown): string {
  if (value === null || value === undefined) return '-'
  if (typeof value === 'string') return value || '-'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return '[unparseable]'
  }
}

export default function FriendInfoSidebar({ friendId, chatStatus, operatorName, notesValue, onNotesChange, onSaveNotes, savingNotes }: Props) {
  const [friend, setFriend] = useState<FriendDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  type MileageState =
    | { kind: 'loading' }
    | { kind: 'error' }
    | { kind: 'data'; summary: MileageSummary; history: MileageHistoryItem[] }
  const [mileage, setMileage] = useState<MileageState>({ kind: 'loading' })
  // 「友だち詳細」に出すメタ情報・タグの設定。取得できないときは既定 (すべて表示) のまま。
  // 取得が終わるまでタグ・メタ情報は出さない (隠す設定の項目が一瞬見えないように)。
  const [displaySettings, setDisplaySettings] = useState<ChatFriendInfoSettings>(defaultChatFriendInfoSettings)
  const [displaySettingsLoaded, setDisplaySettingsLoaded] = useState(false)
  const [displaySettingsOpen, setDisplaySettingsOpen] = useState(false)
  // 設定を変えられるのは owner/admin だけ (Worker 側でも拒否する。ここは表示の出し分け)。
  const canEditDisplay = useStaffIsAdmin()
  // 保存より後に届いた最初の読み込みは古いので捨てる。
  const displaySettingsSaved = useRef(false)

  useEffect(() => {
    let cancelled = false
    api.accountSettings.getChatFriendInfo().then((res) => {
      if (!cancelled && !displaySettingsSaved.current && res.success) setDisplaySettings(res.data)
    }).catch(() => {
      // 取得に失敗しても、既定の表示 (すべて表示) で友だち詳細を出す。
    }).finally(() => {
      if (!cancelled) setDisplaySettingsLoaded(true)
    })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (!friendId) {
      setFriend(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    api.friends.get(friendId).then((res) => {
      if (cancelled) return
      if (res.success && res.data) {
        setFriend(res.data as unknown as FriendDetail)
      } else {
        setError((res as { error?: string }).error ?? '友だち情報を取得できませんでした')
      }
    }).catch((err) => {
      if (cancelled) return
      setError(err instanceof Error ? err.message : String(err))
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [friendId])

  useEffect(() => {
    if (!friendId) {
      setMileage({ kind: 'loading' })
      return
    }
    let cancelled = false
    setMileage({ kind: 'loading' })
    api.friends.mileage(friendId, 10).then((res) => {
      if (cancelled) return
      if (res.success && res.data) {
        setMileage({ kind: 'data', ...res.data })
      } else {
        setMileage({ kind: 'error' })
      }
    }).catch(() => {
      if (!cancelled) setMileage({ kind: 'error' })
    })
    return () => { cancelled = true }
  }, [friendId])

  // リッチメニュー — loading / error / data を区別して、null=未設定 を取得失敗と
  // 混同しないようにする。Codex review (P3) の指摘で導入。
  type RichMenuState =
    | { kind: 'loading' }
    | { kind: 'error' }
    | { kind: 'data'; id: string | null; name: string | null; isDefault: boolean }
  const [richMenu, setRichMenu] = useState<RichMenuState>({ kind: 'loading' })

  useEffect(() => {
    if (!friendId) {
      setRichMenu({ kind: 'loading' })
      return
    }
    let cancelled = false
    setRichMenu({ kind: 'loading' })
    api.friends.richMenu(friendId).then((res) => {
      if (cancelled) return
      if (res.success && res.data) {
        setRichMenu({ kind: 'data', ...res.data })
      } else {
        setRichMenu({ kind: 'error' })
      }
    }).catch(() => {
      if (cancelled) return
      setRichMenu({ kind: 'error' })
    })
    return () => { cancelled = true }
  }, [friendId])

  if (!friendId) return null

  const visibleTags = friend && displaySettingsLoaded ? selectFriendTags(friend.tags, displaySettings) : null
  const visibleMetadata = friend && displaySettingsLoaded ? selectFriendMetadata(friend.metadata ?? {}, displaySettings) : null

  return (
    <div className="w-full lg:w-72 xl:w-80 2xl:w-96 lg:flex-shrink-0 bg-white border-l border-gray-200 flex flex-col overflow-hidden">
      <div className="px-4 py-3 border-b border-gray-200 bg-gray-50 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-700">友だち詳細</h3>
        {canEditDisplay && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            icon={SlidersHorizontalIcon}
            onClick={() => setDisplaySettingsOpen(true)}
          >
            表示設定
          </Button>
        )}
      </div>
      {displaySettingsOpen && (
        <FriendInfoDisplaySettings
          friendMetadata={friend?.metadata ?? null}
          onClose={() => setDisplaySettingsOpen(false)}
          onSaved={(saved) => {
            displaySettingsSaved.current = true
            setDisplaySettings(saved)
            setDisplaySettingsLoaded(true)
            setDisplaySettingsOpen(false)
          }}
        />
      )}

      <div className="flex-1 overflow-y-auto">
        {loading ? (
          <div className="p-4 space-y-3 animate-pulse">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-full bg-gray-200" />
              <div className="flex-1 space-y-2">
                <div className="h-3 bg-gray-200 rounded w-32" />
                <div className="h-2 bg-gray-100 rounded w-20" />
              </div>
            </div>
          </div>
        ) : error ? (
          <div className="p-4 text-xs text-red-600">{error}</div>
        ) : friend ? (
          <div className="divide-y divide-gray-100">
            {/* Profile Header */}
            <div className="p-4 flex items-start gap-3">
              {friend.pictureUrl ? (
                <img src={friend.pictureUrl} alt="" className="w-12 h-12 rounded-full flex-shrink-0" />
              ) : (
                <div className="w-12 h-12 rounded-full bg-gray-200 flex items-center justify-center flex-shrink-0">
                  <span className="text-gray-500 text-base">{(friend.displayName || '?').charAt(0)}</span>
                </div>
              )}
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-gray-900 truncate">{friend.displayName || '名前なし'}</p>
                <p className="text-[11px] text-gray-400 mt-0.5">
                  登録日: {formatDate(friend.createdAt)}
                </p>
                {!friend.isFollowing && (
                  <span className="inline-block mt-1 px-1.5 py-0 rounded text-[10px] font-medium bg-gray-100 text-gray-500">
                    ブロック済
                  </span>
                )}
              </div>
            </div>

            {/* 予約送信 (この友だち1人宛て) */}
            <ScheduledMessagesPanel friendId={friend.id} isFollowing={friend.isFollowing} />

            {/* Harness Mileage — canonical user identity across LINE accounts */}
            <div className="p-4">
              <h4 className="text-[11px] font-medium text-gray-500 mb-2">マイル</h4>
              {mileage.kind === 'loading' ? (
                <div className="h-24 animate-pulse rounded-xl bg-gray-100" />
              ) : mileage.kind === 'error' ? (
                <p className="text-[11px] text-red-500 italic">マイルの取得に失敗しました</p>
              ) : (
                <div className="overflow-hidden rounded-xl bg-gradient-to-br from-gray-900 via-gray-700 to-amber-800 p-3.5 text-white shadow-sm">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-[10px] font-semibold text-white/70">{mileage.summary.programName}</p>
                      <p className="mt-0.5 text-2xl font-bold tabular-nums">
                        {mileage.summary.available.toLocaleString('ja-JP')}
                        <span className="ml-1 text-[11px] font-semibold text-white/70">mile</span>
                      </p>
                      <p className="text-[10px] text-white/60">利用可能</p>
                    </div>
                    {mileage.summary.pending > 0 && (
                      <span className="rounded-full bg-white/15 px-2 py-1 text-[10px] font-medium">
                        確定待ち {mileage.summary.pending.toLocaleString('ja-JP')}
                      </span>
                    )}
                  </div>

                  {mileage.history.length > 0 ? (
                    <div className="mt-3 space-y-1.5 border-t border-white/15 pt-2.5">
                      {mileage.history.slice(0, 3).map((item) => (
                        <div key={item.id} className="flex items-center justify-between gap-2 text-[10px]">
                          <span className="min-w-0 truncate text-white/75">{item.reason}</span>
                          <span className={`shrink-0 font-semibold tabular-nums ${item.amount > 0 ? 'text-amber-200' : 'text-white/80'}`}>
                            {item.amount > 0 ? '+' : ''}{item.amount.toLocaleString('ja-JP')}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-3 border-t border-white/15 pt-2.5 text-[10px] text-white/50">
                      まだマイル履歴はありません
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Status / Operator */}
            {(chatStatus?.status || operatorName) && (
              <div className="p-4 space-y-2">
                {chatStatus?.status && statusLabels[chatStatus.status] && (
                  <div className="flex justify-between items-center">
                    <span className="text-[11px] text-gray-500">対応状況</span>
                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${statusLabels[chatStatus.status].className}`}>
                      {statusLabels[chatStatus.status].label}
                    </span>
                  </div>
                )}
                {operatorName && (
                  <div className="flex justify-between items-center">
                    <span className="text-[11px] text-gray-500">担当者</span>
                    <span className="text-xs text-gray-700">{operatorName}</span>
                  </div>
                )}
              </div>
            )}

            {/* Notes — OAMのノート相当。編集ハンドラが渡された時は編集UI、なければ従来の読み取り表示 */}
            {onSaveNotes ? (
              <div className="p-4">
                <h4 className="text-[11px] font-medium text-gray-500 mb-1.5">個別メモ</h4>
                <InputArea
                  minRows={3}
                  value={notesValue ?? ''}
                  onValueChange={(value) => onNotesChange?.(value)}
                  placeholder="メモを入力..."
                  aria-label="個別メモ"
                />
                <div className="mt-1.5 flex justify-end">
                  <Button
                    onClick={onSaveNotes}
                    disabled={savingNotes}
                    size="xs"
                    variant="secondary"
                    loading={savingNotes}
                  >
                    {savingNotes ? '保存中...' : 'メモ保存'}
                  </Button>
                </div>
              </div>
            ) : chatStatus?.notes ? (
              <div className="p-4">
                <h4 className="text-[11px] font-medium text-gray-500 mb-1.5">個別メモ</h4>
                <p className="text-xs text-gray-700 whitespace-pre-wrap break-words">{chatStatus.notes}</p>
              </div>
            ) : null}

            {/* Tags — 表示設定で選んだタグだけに絞れる */}
            <div className="p-4">
              <h4 className="text-[11px] font-medium text-gray-500 mb-1.5">タグ</h4>
              {visibleTags && visibleTags.tags.length === 0 ? (
                <p className="text-[11px] text-gray-400 italic">
                  {visibleTags.hiddenCount > 0 ? '表示対象のタグなし' : 'タグなし'}
                </p>
              ) : (
                <div className="flex flex-wrap gap-1">
                  {visibleTags?.tags.map((tag) => (
                    <span
                      key={tag.id}
                      className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-medium"
                      style={{
                        backgroundColor: `${tag.color}20`,
                        color: tag.color,
                      }}
                    >
                      {tag.name}
                    </span>
                  ))}
                </div>
              )}
              {visibleTags && visibleTags.hiddenCount > 0 && (
                <p className="text-[10px] text-gray-400 mt-1.5">ほか {visibleTags.hiddenCount} 件は表示設定で非表示</p>
              )}
            </div>

            {/* Rich Menu */}
            <div className="p-4">
              <h4 className="text-[11px] font-medium text-gray-500 mb-1.5">リッチメニュー</h4>
              {richMenu.kind === 'loading' ? (
                <p className="text-[11px] text-gray-400 italic">読み込み中...</p>
              ) : richMenu.kind === 'error' ? (
                <p className="text-[11px] text-red-500 italic">取得に失敗しました</p>
              ) : richMenu.id === null ? (
                <p className="text-[11px] text-gray-400 italic">未設定</p>
              ) : (
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs text-gray-700">{richMenu.name ?? '(名前なし)'}</span>
                  {richMenu.isDefault && (
                    <span className="px-1.5 py-0 rounded text-[10px] font-medium bg-gray-100 text-gray-500">
                      デフォルト
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Metadata custom fields — 表示設定で項目・順番・表示名を選べる */}
            {visibleMetadata && (visibleMetadata.rows.length > 0 || visibleMetadata.hiddenCount > 0) && (
              <div className="p-4">
                <h4 className="text-[11px] font-medium text-gray-500 mb-2">友だち情報</h4>
                {visibleMetadata.rows.length > 0 && (
                  <dl className="space-y-2 text-xs">
                    {visibleMetadata.rows.map((row) => (
                      <div key={row.key}>
                        <dt
                          className={`text-[10px] text-gray-400 ${row.label === row.key ? 'uppercase tracking-wide' : ''}`}
                          title={row.label === row.key ? undefined : row.key}
                        >
                          {row.label}
                        </dt>
                        <dd className="text-gray-700 mt-0.5 whitespace-pre-wrap break-words">
                          {row.empty ? '-' : renderValue(row.value)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
                {visibleMetadata.hiddenCount > 0 && (
                  <p className={`text-[10px] text-gray-400 ${visibleMetadata.rows.length > 0 ? 'mt-2' : ''}`}>
                    ほか {visibleMetadata.hiddenCount} 項目は表示設定で非表示
                  </p>
                )}
              </div>
            )}

            {/* Form answers — save_to_metadata の設定に関係なく回答履歴を表示 */}
            {friend.formSubmissions?.length > 0 && (
              <div className="p-4">
                <h4 className="text-[11px] font-medium text-gray-500 mb-2">フォーム回答</h4>
                <div className="space-y-3">
                  {friend.formSubmissions.map((submission) => {
                    const labels = new Map(submission.fields.map((field) => [field.name, field.label]))
                    const answers = Object.entries(submission.data).filter(([key]) => !key.startsWith('_'))
                    return (
                      <div key={submission.id} className="rounded-lg border border-gray-100 bg-gray-50 p-3">
                        <div className="flex items-start justify-between gap-2">
                          <p className="text-xs font-medium text-gray-700 break-words">{submission.formName}</p>
                          <time className="shrink-0 text-[10px] text-gray-400">
                            {formatDate(submission.createdAt)}
                          </time>
                        </div>
                        <dl className="mt-2 space-y-2">
                          {answers.map(([key, value]) => (
                            <div key={key}>
                              <dt className="text-[10px] text-gray-400">{labels.get(key) ?? key}</dt>
                              <dd className="mt-0.5 whitespace-pre-wrap break-words text-xs text-gray-700">
                                {renderValue(value)}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {/*
              編集導線は将来追加予定 (現在の /friends は ?id= をハンドルしないため、
              リンク先が機能しない → Codex review で指摘済 → 代わりに削除。
              編集 UI が出来たら復活させる)。
            */}
          </div>
        ) : (
          <div className="p-4 text-xs text-gray-400">友だち情報がありません</div>
        )}
      </div>
    </div>
  )
}
