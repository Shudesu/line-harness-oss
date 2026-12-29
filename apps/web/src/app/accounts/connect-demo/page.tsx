'use client'

import { useState } from 'react'
import { Button } from '@cloudflare/kumo/components/button'
import LineConnectFields, { type VerifyState } from '@/components/accounts/line-connect-fields'
import { nextActionAfterConnect, type CredentialsInput, type VerifyReason } from '@/lib/line-credentials'

// モックだけで接続画面の全状態を見るデモ（API 不要）。画面確認・スクショ・T-559 の図解/動画差し込み確認用。
const SECRET = '0123456789abcdef0123456789abcdef'
const TOKEN = 'A'.repeat(60) + '+/' + 'b'.repeat(60) + '='

const PRESETS: Array<{ label: string; value: CredentialsInput; verify: VerifyState }> = [
  { label: '1. 初期（空）', value: { channelId: '', channelSecret: '', channelAccessToken: '' }, verify: { status: 'idle' } },
  { label: '2. 取り違え（secret を ID 欄に）', value: { channelId: SECRET, channelSecret: '', channelAccessToken: '' }, verify: { status: 'idle' } },
  { label: '3. 短すぎる token', value: { channelId: '1234567890', channelSecret: SECRET, channelAccessToken: 'A'.repeat(40) }, verify: { status: 'idle' } },
  { label: '4. 形式OK（確認前）', value: { channelId: '1234567890', channelSecret: SECRET, channelAccessToken: TOKEN }, verify: { status: 'idle' } },
  { label: '5. 確認中', value: { channelId: '1234567890', channelSecret: SECRET, channelAccessToken: TOKEN }, verify: { status: 'checking' } },
  { label: '6. 失敗: token 無効', value: { channelId: '1234567890', channelSecret: SECRET, channelAccessToken: TOKEN }, verify: { status: 'fail', reason: 'token_invalid' } },
  { label: '7. 失敗: secret 不一致', value: { channelId: '1234567890', channelSecret: SECRET, channelAccessToken: TOKEN }, verify: { status: 'fail', reason: 'secret_mismatch' as VerifyReason } },
  { label: '8. 失敗: 別チャネルの値', value: { channelId: '1234567890', channelSecret: SECRET, channelAccessToken: TOKEN }, verify: { status: 'fail', reason: 'credentials_mismatch' } },
  { label: '8b. 失敗: 通信', value: { channelId: '1234567890', channelSecret: SECRET, channelAccessToken: TOKEN }, verify: { status: 'fail', reason: 'network' } },
  { label: '9. 成功', value: { channelId: '1234567890', channelSecret: SECRET, channelAccessToken: TOKEN }, verify: { status: 'ok', displayName: 'デモ公式アカウント', basicId: '@demo123' } },
]

export default function ConnectDemoPage() {
  const [idx, setIdx] = useState(0)
  const [value, setValue] = useState<CredentialsInput>(PRESETS[0].value)
  const [verify, setVerify] = useState<VerifyState>(PRESETS[0].verify)
  const [withMedia, setWithMedia] = useState(false)
  const next = nextActionAfterConnect({ webhookConfirmed: false, friendCount: 0 })

  const pick = (i: number) => { setIdx(i); setValue(PRESETS[i].value); setVerify(PRESETS[i].verify) }

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <h1 className="text-lg font-bold">公式LINE 接続画面デモ（モック）</h1>
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="状態">
        {PRESETS.map((p, i) => (
          <Button key={p.label} type="button" size="xs" variant={i === idx ? 'primary' : 'secondary'} onClick={() => pick(i)}>{p.label}</Button>
        ))}
        <Button type="button" size="xs" variant={withMedia ? 'primary' : 'secondary'} onClick={() => setWithMedia((v) => !v)}>
          図解・動画あり {withMedia ? 'ON' : 'OFF'}
        </Button>
      </div>
      <LineConnectFields
        value={value}
        onChange={(partial) => { setValue((v) => ({ ...v, ...partial })); setVerify({ status: 'idle' }) }}
        verify={verify}
        onVerify={() => setVerify({ status: 'ok', displayName: 'デモ公式アカウント', basicId: '@demo123' })}
        media={withMedia ? {
          channelId: { imageUrl: '/icon.svg' },
          channelSecret: { imageUrl: '/icon.svg' },
          channelAccessToken: { imageUrl: '/icon.svg', videoUrl: 'about:blank' },
        } : undefined}
      />
      {verify.status === 'ok' ? (
        <div className="rounded-lg border border-kumo-line p-4 text-sm">
          <p className="font-semibold">次にやること：{next.label}</p>
          <p className="text-xs text-kumo-subtle">{next.hint}</p>
        </div>
      ) : null}
    </div>
  )
}
