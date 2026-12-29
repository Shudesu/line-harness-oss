// 作成フォームのつまずき対策（T-1613）。
// 初期値のままだと必須項目が空で 400 になり、英語の生エラーを見て何度もやり直す人がいた。
// 送る前に「何を入れるか」を日本語で1つだけ伝え、サーバーのエラーも日本語にする。

const REQUIRED_PARAM: Record<string, { key: string; label: string }> = {
  add_tag: { key: 'tagId', label: 'タグID' },
  remove_tag: { key: 'tagId', label: 'タグID' },
  start_scenario: { key: 'scenarioId', label: 'シナリオID' },
  send_webhook: { key: 'url', label: '送信先URL' },
  switch_rich_menu: { key: 'richMenuId', label: 'リッチメニューID' },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 送信前に、空の必須項目を1つだけ見つけて日本語で返す。問題なければ null。 */
export function findMissingActionParam(actions: unknown[]): string | null {
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i]
    if (!isRecord(action) || typeof action.type !== 'string') continue
    const required = REQUIRED_PARAM[action.type]
    if (!required) continue
    const params = isRecord(action.params) ? action.params : {}
    const value = params[required.key] ?? action[required.key]
    if (typeof value !== 'string' || value.trim() === '') {
      return `アクション${i + 1}の「${required.label}」が空です。"${required.key}": "" の中に${required.label}を入れてください。`
    }
  }
  return null
}

/** サーバーの英語エラーを、次にやることが分かる日本語にする。 */
export function friendlyAutomationError(raw: string): string {
  const message = raw.trim()
  const required = /^action\.(\w+) is required$/.exec(message)
  if (required) {
    const label = Object.values(REQUIRED_PARAM).find((p) => p.key === required[1])?.label ?? required[1]
    return `「${label}」が空です。アクションの "${required[1]}" に値を入れてください。`
  }
  if (message === 'send_message requires content or template_id') return 'メッセージの本文（content）かテンプレートID（template_id）のどちらかを入れてください。'
  if (message.startsWith('Unknown action type:')) return 'アクションの type が正しくありません。add_tag・remove_tag・start_scenario・send_message・send_webhook・switch_rich_menu などから選んでください。'
  if (message === 'name, eventType, actions are required') return 'ルール名とアクションを入れてください。'
  if (message === 'webhook_url_invalid') return 'Webhookの送信先URLが使えません。公開されたhttps://のURLを入れてください。'
  if (message === 'Not found') return 'このルールは見つかりません。画面を読み込み直してください。'
  if (message === 'Internal server error') return 'うまく保存できませんでした。少し待ってからもう一度お試しください。'
  return message
}
