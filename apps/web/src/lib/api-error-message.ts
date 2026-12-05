/**
 * API エラーを「何が起きたか＋次にやること」の日本語にする。
 *
 * 以前は内容に関係なく `API error: 400` と表示していたため、利用者は何を直せばよいか
 * 分からなかった。サーバーが利用者向けに書いた日本語の説明はそのまま見せ、内部向けの
 * 英語の文言は状況別の案内に置き換える（英語の原文は確認用に末尾へ添える）。
 */
const GUIDANCE: Record<number, string> = {
  400: '入力内容を確認してください。必須の項目が空か、形式が合っていない可能性があります。',
  401: 'ログインの有効期限が切れました。ログインし直してから、もう一度お試しください。',
  403: 'この操作を行う権限がありません。管理者に権限の追加を依頼してください。',
  404: '対象が見つかりません。すでに削除されたか、別のアカウントのものです。画面を再読み込みして確認してください。',
  409: '他の操作と重なったか、すでに処理済みです。画面を再読み込みして、最新の状態を確認してください。',
  413: '送信した内容が大きすぎます。画像やファイルのサイズを小さくしてお試しください。',
  422: '入力内容を確認してください。受け付けられない値が含まれています。',
  429: '短時間に操作が続いたため、一時的に制限されています。1分ほど待ってからお試しください。',
}
const SERVER_SIDE = 'サーバー側で処理できませんでした。時間をおいてもう一度お試しください。続く場合は、行った操作と時刻を添えて管理者へご連絡ください。'
const UNKNOWN = '処理を完了できませんでした。画面を再読み込みして、もう一度お試しください。'

// ひらがな・カタカナ・漢字を含む文は、利用者向けに書かれた説明として扱う。
const JAPANESE = /[぀-ヿ一-鿿]/
// 英語の内部文言を添えるのは短い1行だけ（スタックトレースや長い応答を画面に出さない）。
const SAFE_DETAIL = /^[\x20-\x7e]{1,120}$/

export function apiErrorMessage(status: number, serverError?: unknown): string {
  const detail = typeof serverError === 'string' ? serverError.trim() : ''
  if (detail === 'insufficient_role') return '権限がありません。管理者に依頼してください。'
  if (detail && JAPANESE.test(detail)) return detail.length > 400 ? detail.slice(0, 400) + '…' : detail
  const guidance = GUIDANCE[status] ?? (status >= 500 ? SERVER_SIDE : UNKNOWN)
  // 5xx の内部文言（Internal server error など）は利用者の助けにならないので添えない。
  const shown = status < 500 && SAFE_DETAIL.test(detail) && !/internal/i.test(detail) ? `／詳細: ${detail}` : ''
  return `${guidance}（エラー ${status}${shown}）`
}
