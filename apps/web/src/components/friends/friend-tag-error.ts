// タグ操作のつまずき対策（T-2075）。
// 友だちが見つからない（404）などで拒否されても「失敗しました」だけが出て、
// 何度も押し直す人がいた。サーバーが返した「次にやること」をそのまま見せ、
// 見つからない場合は一覧を読み直して、消えた行から再操作できないようにする。
import { ApiError } from '@/lib/api'

export interface FriendTagFailure {
  message: string
  /** 対象が見つからない／競合のとき true。一覧を読み直すべき。 */
  shouldRefresh: boolean
}

export function friendTagFailure(err: unknown, action: '追加' | '削除'): FriendTagFailure {
  if (err instanceof ApiError) {
    const stale = err.status === 404 || err.status === 409
    if (stale) {
      return { message: 'この友だちはすでに一覧から無くなっています。一覧を更新しました。表示された友だちから操作してください。', shouldRefresh: true }
    }
    return { message: `タグを${action}できませんでした。${err.message}`, shouldRefresh: false }
  }
  return { message: `タグを${action}できませんでした。通信を確認して、もう一度お試しください。`, shouldRefresh: false }
}
