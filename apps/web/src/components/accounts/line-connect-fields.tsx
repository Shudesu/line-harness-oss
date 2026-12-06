'use client'

import type { ReactNode } from 'react'
import { Banner } from '@cloudflare/kumo/components/banner'
import { Button } from '@cloudflare/kumo/components/button'
import { Input } from '@cloudflare/kumo/components/input'
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input'
import {
  checkAll,
  allFormatOk,
  cleanPasted,
  explainVerifyFailure,
  type CredentialField,
  type CredentialsInput,
  type FieldCheck,
  type VerifyReason,
} from '@/lib/line-credentials'
import { withBasePath } from '@/lib/base-path'

// 公式LINE の接続3点（チャネルID / secret / access token）を、
// 「入力欄の真横に取得場所の説明」「貼った瞬間に検証」「接続を確認」で入力させる。
// 状態は親が持つ（作成フォーム・編集モーダル・デモで共用する純表示コンポーネント）。

export type VerifyState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'ok'; displayName: string | null; basicId: string | null }
  | { status: 'fail'; reason: VerifyReason }

export interface GuideMedia {
  /** 図解（画像URL）。無ければ差し込み口のプレースホルダを出す */
  imageUrl?: string
  /** 動画（埋め込みURL。T-559 の成果物を差し込む） */
  videoUrl?: string
}

interface FieldGuide {
  field: CredentialField
  step: number
  /** 画面図の赤枠の番号 */
  mark: number
  /** 既定の画面図（仮置きの図解。実画面のスクリーンショットに差し替える） */
  image: string
  title: string
  where: string
  tip: string
}

/** 全SNS共通の流れ（Cloud の接続画面と同じ見た目・同じ順番） */
export const CONNECT_FLOW = ['外部コンソールを開く', '値をコピー', '貼る', '検証', '完了'] as const

export const FIELD_GUIDES: FieldGuide[] = [
  {
    field: 'channelId',
    step: 2,
    mark: 1,
    image: '/guides/line/01-basic.svg',
    title: 'チャネルID',
    where: 'LINE Developers > 対象チャネル > 「チャネル基本設定」タブ > いちばん上のチャネルID',
    tip: '数字だけ（約10桁）。LINE Login チャネルの ID と取り違えないでください。',
  },
  {
    field: 'channelSecret',
    step: 3,
    mark: 2,
    image: '/guides/line/01-basic.svg',
    title: 'チャネルシークレット',
    where: 'LINE Developers > 同じ「チャネル基本設定」タブ > チャネルシークレット',
    tip: '英数字32文字。',
  },
  {
    field: 'channelAccessToken',
    step: 4,
    mark: 3,
    image: '/guides/line/02-token.svg',
    title: 'チャネルアクセストークン',
    where: 'LINE Developers > 「Messaging API設定」タブ > いちばん下 > チャネルアクセストークン（長期）> 「発行」',
    tip: '100文字以上の長い文字列。発行時に1度だけ全文が見えるので、そのままコピーします。',
  },
]

function FieldHelp({ guide, media }: { guide: FieldGuide; media?: GuideMedia }) {
  return (
    <aside
      className="rounded-lg border border-kumo-line bg-kumo-tint p-3 text-xs text-kumo-subtle"
      data-guide={guide.field}
    >
      <p className="mb-1 font-semibold text-kumo-strong">
        <span aria-hidden className="mr-1 inline-block h-5 w-5 rounded-full bg-red-600 text-center text-[11px] leading-5 text-white">{guide.mark}</span>
        外部コンソールの「{guide.title}」の場所
      </p>
      <p className="mb-1 leading-5">{guide.where}</p>
      <p className="mb-2 leading-5">{guide.tip}</p>
      <img
        src={media?.imageUrl ?? withBasePath(guide.image)}
        alt={`「${guide.title}」の場所の画面図（番号${guide.mark}の赤枠）`}
        data-media-slot={`image:${guide.field}`}
        className="w-full rounded border border-kumo-line"
        loading="lazy"
      />
      {media?.imageUrl ? null : <p className="mt-1 text-[11px]">図解（仮置き）です。実際の画面とは見た目が少し違います。{guide.mark}番の赤枠と同じ場所を探してください。</p>}
      {media?.videoUrl ? (
        <iframe
          src={media.videoUrl}
          title={`${guide.title} の取得方法（動画）`}
          className="mt-2 aspect-video w-full rounded border border-kumo-line"
          allowFullScreen
        />
      ) : null}
    </aside>
  )
}

function fieldError(check: FieldCheck): string | undefined {
  return check.level === 'error' ? check.message : undefined
}

export default function LineConnectFields({
  value,
  onChange,
  verify,
  onVerify,
  media,
  optionalKeep = false,
}: {
  value: CredentialsInput
  onChange: (partial: Partial<CredentialsInput>) => void
  verify: VerifyState
  onVerify: () => void
  media?: Partial<Record<CredentialField, GuideMedia>>
  /** 編集時: 空欄＝現状維持 */
  optionalKeep?: boolean
}) {
  const checks = checkAll(value)
  const formatOk = allFormatOk(value)

  // 貼り付け時に空白・改行・引用符を自動で落とす（手で消させない）
  const paste = (field: CredentialField) => (v: string) => onChange({ [field]: cleanPasted(v) } as Partial<CredentialsInput>)

  const rows: Array<{ guide: FieldGuide; input: ReactNode }> = [
    {
      guide: FIELD_GUIDES[0],
      input: (
        <Input
          label="チャネルID"
          value={value.channelId}
          onValueChange={paste('channelId')}
          placeholder="1234567890"
          required={!optionalKeep}
          inputMode="numeric"
          error={fieldError(checks.channelId)}
          description={checks.channelId.level === 'ok' ? '✓ 形式OK' : undefined}
        />
      ),
    },
    {
      guide: FIELD_GUIDES[1],
      input: (
        <SensitiveInput
          label="チャネルシークレット"
          value={value.channelSecret}
          onValueChange={paste('channelSecret')}
          required={!optionalKeep}
          error={fieldError(checks.channelSecret)}
          description={checks.channelSecret.level === 'ok' ? '✓ 形式OK' : optionalKeep ? '空欄なら現在の値を維持' : undefined}
        />
      ),
    },
    {
      guide: FIELD_GUIDES[2],
      input: (
        <SensitiveInput
          label="チャネルアクセストークン（長期）"
          value={value.channelAccessToken}
          onValueChange={paste('channelAccessToken')}
          required={!optionalKeep}
          error={fieldError(checks.channelAccessToken)}
          description={checks.channelAccessToken.level === 'ok' ? '✓ 形式OK' : optionalKeep ? '空欄なら現在の値を維持。再発行した場合のみ入力' : undefined}
        />
      ),
    },
  ]

  return (
    <div className="space-y-4" data-testid="line-connect-fields">
      <ol className="flex flex-wrap gap-2 text-xs" aria-label="接続の5ステップ" data-testid="connect-rail">
        {CONNECT_FLOW.map((label, i) => (
          <li key={label} className="rounded-full border border-kumo-line px-3 py-1 text-kumo-subtle">
            {i + 1}. {label}
          </li>
        ))}
      </ol>
      <div className="rounded-lg border border-kumo-line p-3 text-sm">
        <p className="font-semibold text-kumo-strong">① 外部コンソールを開く：LINE Developers</p>
        <p className="mt-1 text-xs text-kumo-subtle">
          <a
            className="font-semibold text-kumo-link underline"
            href="https://developers.line.biz/console/"
            target="_blank"
            rel="noopener noreferrer"
          >
            LINE Developers コンソールを新しいタブで開く ↗
          </a>
          　→ 対象の「Messaging API チャネル」を選ぶと、下の3つが見つかります。このタブは開いたままにしてください。
        </p>
      </div>

      {rows.map(({ guide, input }) => (
        <div key={guide.field} className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
          <div>{input}</div>
          <FieldHelp guide={guide} media={media?.[guide.field]} />
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="secondary"
          disabled={!formatOk || verify.status === 'checking'}
          loading={verify.status === 'checking'}
          onClick={onVerify}
        >
          接続を確認
        </Button>
        {!formatOk ? <span className="text-xs text-kumo-subtle">3つとも入力すると押せます</span> : null}
      </div>

      {verify.status === 'ok' ? (
        <Banner
          variant="default"
          title="LINE と接続できました"
          description={`公式アカウント「${verify.displayName ?? '名称未取得'}」${verify.basicId ? `（${verify.basicId}）` : ''}を確認しました。下の「登録」を押すと完了です。`}
        />
      ) : null}
      {verify.status === 'fail' ? (
        <Banner variant="error" title="接続できませんでした" description={explainVerifyFailure(verify.reason)} />
      ) : null}
    </div>
  )
}
