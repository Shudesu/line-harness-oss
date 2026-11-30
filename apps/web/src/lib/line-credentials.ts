// 公式LINE（Messaging API）の接続情報を、貼り付けた瞬間にその場で検査する純関数。
// 形式の目安は LINE Developers の仕様に基づく:
//   Channel ID     … 数字のみ（通常10桁）
//   Channel secret … 英数字32文字（16進）
//   Channel access token (long-lived) … 100文字超の英数字・記号（+ / = を含む）
// 出典: https://developers.line.biz/ja/docs/messaging-api/channel-access-tokens/
// 形式チェックは「明らかな間違い」だけを止める。最終判定は worker の verify-credentials（LINE への実接続）が行う。

export type CredentialField = 'channelId' | 'channelSecret' | 'channelAccessToken'

export type FieldCheck =
  | { level: 'empty' }
  | { level: 'ok' }
  | { level: 'error'; message: string }

export interface CredentialsInput {
  channelId: string
  channelSecret: string
  channelAccessToken: string
}

const HEX32 = /^[0-9a-fA-F]{32}$/
const DIGITS = /^\d+$/
const TOKEN_CHARS = /^[A-Za-z0-9+/=_\-.]+$/

/** 貼り付け時に混ざりがちな前後の空白・改行・全角スペース・引用符を取り除く */
export function cleanPasted(value: string): string {
  return value.replace(/[\s　]+/g, '').replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '')
}

export function looksLikeToken(v: string): boolean {
  return v.length >= 100 && TOKEN_CHARS.test(v)
}

export function checkChannelId(raw: string): FieldCheck {
  const v = cleanPasted(raw)
  if (!v) return { level: 'empty' }
  if (HEX32.test(v) && !DIGITS.test(v)) {
    return { level: 'error', message: 'これは Channel secret（英数字32文字）のようです。Channel ID は数字だけ（約10桁）の欄です。' }
  }
  if (looksLikeToken(v)) {
    return { level: 'error', message: 'これは Channel access token のようです。Channel ID は数字だけ（約10桁）の欄です。' }
  }
  if (!DIGITS.test(v)) return { level: 'error', message: 'Channel ID は数字だけです。英字や記号が含まれています。' }
  if (v.length < 8 || v.length > 12) {
    return { level: 'error', message: `Channel ID は通常10桁です（今は${v.length}桁）。コピー漏れ・余分な文字がないか確認してください。` }
  }
  return { level: 'ok' }
}

export function checkChannelSecret(raw: string): FieldCheck {
  const v = cleanPasted(raw)
  if (!v) return { level: 'empty' }
  if (looksLikeToken(v)) {
    return { level: 'error', message: 'これは Channel access token のようです。Channel secret は英数字32文字の欄です。' }
  }
  if (DIGITS.test(v) && v.length <= 12) {
    return { level: 'error', message: 'これは Channel ID のようです。Channel secret は英数字32文字の欄です。' }
  }
  if (v.length !== 32) {
    return { level: 'error', message: `Channel secret は32文字です（今は${v.length}文字）。コピー漏れがないか確認してください。` }
  }
  if (!HEX32.test(v)) return { level: 'error', message: 'Channel secret は英数字（0-9, a-f）だけです。別の値を貼っていませんか？' }
  return { level: 'ok' }
}

export function checkChannelAccessToken(raw: string): FieldCheck {
  const v = cleanPasted(raw)
  if (!v) return { level: 'empty' }
  if (HEX32.test(v)) {
    return { level: 'error', message: 'これは Channel secret のようです。Channel access token は100文字以上の長い文字列です。' }
  }
  if (DIGITS.test(v) && v.length <= 12) {
    return { level: 'error', message: 'これは Channel ID のようです。Channel access token は100文字以上の長い文字列です。' }
  }
  if (!TOKEN_CHARS.test(v)) return { level: 'error', message: '使えない文字が含まれています。日本語や記号が混ざっていないか確認してください。' }
  if (v.length < 100) {
    return { level: 'error', message: `短すぎます（${v.length}文字）。途中で切れている可能性があります。「Issue」後に表示された全文をコピーしてください。` }
  }
  return { level: 'ok' }
}

export function checkAll(input: CredentialsInput): Record<CredentialField, FieldCheck> {
  return {
    channelId: checkChannelId(input.channelId),
    channelSecret: checkChannelSecret(input.channelSecret),
    channelAccessToken: checkChannelAccessToken(input.channelAccessToken),
  }
}

export function allFormatOk(input: CredentialsInput): boolean {
  return Object.values(checkAll(input)).every((c) => c.level === 'ok')
}

/** worker の verify-credentials が返す理由コード → 日本語（何が違うか＋次の一手） */
export type VerifyReason = 'token_invalid' | 'secret_mismatch' | 'channel_id_mismatch' | 'credentials_mismatch' | 'network' | 'bad_format'

export function explainVerifyFailure(reason: VerifyReason): string {
  switch (reason) {
    case 'token_invalid':
      return 'Channel access token が LINE に拒否されました。期限切れ・再発行済み・別チャネルの値の可能性があります。LINE Developers の「Messaging API設定」で「Issue」し直した最新の値を貼ってください。'
    case 'secret_mismatch':
      return 'Channel secret が Channel ID と一致しません。「チャネル基本設定」の Channel secret をコピーし直してください。'
    case 'channel_id_mismatch':
      return 'Channel ID が違うようです。「チャネル基本設定」の先頭にある Channel ID（数字）を確認してください。Login チャネルの ID と取り違えやすいので注意。'
    case 'credentials_mismatch':
      return '3つの値が別々の公式アカウントのものです。複数のチャネルを開いていませんか？ 同じチャネルの「チャネル基本設定」と「Messaging API設定」から取り直してください。'
    case 'network':
      return 'LINE に接続できませんでした。少し待ってからもう一度「接続を確認」を押してください。'
    case 'bad_format':
      return '形式が正しくありません。赤字の説明に従って直してください。'
  }
}

/** 接続手順の数え上げ（AUDIT / PR の表と同じ数字をコードから出し、ズレを防ぐ） */
export const CONNECT_STEPS = [
  { id: 'open', title: 'LINE Developers を開く', where: 'https://developers.line.biz/console/' },
  { id: 'channel-id', title: 'Channel ID を見つける', where: 'チャネル基本設定 > 上部の Channel ID' },
  { id: 'secret', title: 'Channel secret を見つける', where: 'チャネル基本設定 > Channel secret' },
  { id: 'token', title: 'Channel access token を発行する', where: 'Messaging API設定 > 一番下 > Channel access token (long-lived) > Issue' },
] as const

export interface NextAction {
  label: string
  href: string
  hint: string
}

/** 接続できた直後に出す「次にやること」を1つだけ返す */
export function nextActionAfterConnect(state: { webhookConfirmed: boolean; friendCount: number }): NextAction {
  // Webhook の登録が確認できるまでは、必ず Webhook を先に案内する（LIFF ID の有無では判断できない）
  if (!state.webhookConfirmed) {
    return {
      label: 'Webhook URL を LINE Developers に登録する',
      href: '/accounts',
      hint: '友だち追加・メッセージ受信に必要です。下に表示された URL をコピーして貼ります。',
    }
  }
  if (state.friendCount === 0) {
    return { label: '友だち追加リンクを確認する', href: '/', hint: 'ダッシュボードのリンクを自分のLINEで開いて、受信を試します。' }
  }
  return { label: '最初のメッセージを送る', href: '/broadcasts', hint: '一斉配信から、テスト配信を送れます。' }
}
