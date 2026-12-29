import { ApiError } from './api'

/** サーバー側の失敗のあと、同じ保存を連打させない待ち時間（秒）。 */
export const SAVE_RETRY_WAIT_SECONDS = 10

export type AccountSaveFailure = {
  /** 画面に出す文。最初に「次にやること」を1つだけ書く。 */
  message: string
  /** 0 より大きいとき、その秒数だけ保存ボタンを止める。 */
  waitSeconds: number
}

/**
 * アカウント保存・状態切替が失敗したときの案内。
 * 以前は例外の中身を捨てて「保存に失敗しました」だけを出していたため、
 * 利用者は何を直せばよいか分からず、サーバーエラーでも短い間に何度もやり直していた。
 */
export function accountSaveFailure(err: unknown): AccountSaveFailure {
  if (err instanceof ApiError) {
    if (err.status >= 500) {
      return {
        message: `${SAVE_RETRY_WAIT_SECONDS}秒待ってから、1回だけやり直してください。直らないときは、この画面を閉じて一覧を開き直してください。（エラー ${err.status}）`,
        waitSeconds: SAVE_RETRY_WAIT_SECONDS,
      }
    }
    return { message: err.message, waitSeconds: 0 }
  }
  return {
    message: '通信できませんでした。電波を確認して、1回だけやり直してください。',
    waitSeconds: 0,
  }
}
