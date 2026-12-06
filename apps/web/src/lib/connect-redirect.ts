const CONNECT_REDIRECT_KEY = 'lh_connect_redirected'

/**
 * 未接続の初回導線は1タブにつき1回だけ。Worker の環境変数だけで LINE を
 * 接続している環境は一覧が 0 件のままなので、毎回送るとダッシュボードを開けない。
 * 記録できないときは送らない（案内はダッシュボードのチェックリストにも出る）。
 */
export function claimConnectRedirect(storage: () => Pick<Storage, 'getItem' | 'setItem'>): boolean {
  try {
    const store = storage()
    if (store.getItem(CONNECT_REDIRECT_KEY)) return false
    store.setItem(CONNECT_REDIRECT_KEY, '1')
    return true
  } catch {
    return false
  }
}
