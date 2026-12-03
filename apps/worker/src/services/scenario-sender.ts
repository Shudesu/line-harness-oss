import {
  getLineAccountById,
  getLineAccountByChannelId,
  resolveDefaultLineAccount,
} from '@line-crm/db';

type ChannelAccount = Awaited<ReturnType<typeof getLineAccountByChannelId>>;

export type SenderAccount = Awaited<ReturnType<typeof getLineAccountById>>;

/**
 * 送信に使うアカウント。
 * friend 自身 → 呼び出し側が指定したチャネル → テナントに1本しか無ければその行。
 * ここで ID を取りこぼすと「正しいチャネルから送られたのに LIFF リンクだけ
 * 持ち主不明」になり、その友だちがグローバルの LIFF 同意画面へ飛ぶ
 * （Codex review round 1 の指摘）。トークンと装飾で同じ行を使うのが要点。
 */
export async function resolveSendAccount(
  db: D1Database,
  accountChannelId: string | null | undefined,
  friendAccountId: string | null | undefined,
  ctxAccount: ChannelAccount,
): Promise<SenderAccount> {
  const friendOwnAccount = friendAccountId
    ? await getLineAccountById(db, friendAccountId)
    : null;
  return (
    (accountChannelId ? ctxAccount : friendOwnAccount ?? ctxAccount) ??
    (await resolveDefaultLineAccount(db))
  );
}

/**
 * Is this sender the scenario account's own bot? No sender account means the
 * default token is used: allow it only when that token is the scenario
 * account's own.
 */
export function senderOwnsScenario(
  owner: SenderAccount,
  scenarioAccountId: string,
  senderId: string | null,
  defaultAccessToken: string,
): boolean {
  return senderId
    ? senderId === scenarioAccountId
    : owner?.channel_access_token === defaultAccessToken;
}
