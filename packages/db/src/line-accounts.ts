import { jstNow } from './utils.js';
// =============================================================================
// LINE Accounts — Multi-Account Management
// =============================================================================

export interface LineAccount {
  id: string;
  channel_id: string;
  name: string;
  channel_access_token: string;
  channel_secret: string;
  login_channel_id: string | null;
  login_channel_secret: string | null;
  liff_id: string | null;
  is_active: number;
  country: string | null;
  role: string | null;
  display_order: number;
  token_expires_at: string | null;
  og_site_name: string | null;
  og_default_image_url: string | null;
  og_default_description: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateLineAccountInput {
  channelId: string;
  name: string;
  channelAccessToken: string;
  channelSecret: string;
  loginChannelId?: string | null;
  loginChannelSecret?: string | null;
  liffId?: string | null;
  ogSiteName?: string | null;
  ogDefaultImageUrl?: string | null;
  ogDefaultDescription?: string | null;
}

export async function createLineAccount(
  db: D1Database,
  input: CreateLineAccountInput,
): Promise<LineAccount> {
  const id = crypto.randomUUID();
  const now = jstNow();

  // Auto-fill display_order to (max existing + 1) so new accounts go to the end.
  // COALESCE handles the empty-table case: -1 + 1 = 0.
  const orderRow = await db
    .prepare(`SELECT COALESCE(MAX(display_order), -1) + 1 AS next FROM line_accounts`)
    .first<{ next: number }>();
  const displayOrder = orderRow?.next ?? 0;

  await db
    .prepare(
      `INSERT INTO line_accounts
         (id, channel_id, name, channel_access_token, channel_secret,
          login_channel_id, login_channel_secret, liff_id,
          is_active, display_order,
          og_site_name, og_default_image_url, og_default_description,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.channelId,
      input.name,
      input.channelAccessToken,
      input.channelSecret,
      input.loginChannelId ?? null,
      input.loginChannelSecret ?? null,
      input.liffId ?? null,
      displayOrder,
      input.ogSiteName ?? null,
      input.ogDefaultImageUrl ?? null,
      input.ogDefaultDescription ?? null,
      now,
      now,
    )
    .run();

  return (await getLineAccountById(db, id))!;
}

export async function getLineAccountById(
  db: D1Database,
  id: string,
): Promise<LineAccount | null> {
  return db
    .prepare(`SELECT * FROM line_accounts WHERE id = ?`)
    .bind(id)
    .first<LineAccount>();
}

export async function getLineAccounts(db: D1Database): Promise<LineAccount[]> {
  const result = await db
    .prepare(`SELECT * FROM line_accounts ORDER BY display_order ASC, created_at ASC`)
    .all<LineAccount>();
  return result.results;
}

/**
 * アカウント文脈を持たない送信経路で使うチャネルアクセストークンを決める。
 *
 * 送信系はどこも「env の `LINE_CHANNEL_ACCESS_TOKEN` を既定にして、friend や
 * リンクからアカウントが分かればそれで上書きする」という形になっている。この既定が
 * 曲者で、`friends.line_account_id` が NULL のまま（webhook がアカウントを解決
 * できなかった友だち、アカウント登録より前に入った友だち）だと env の値が使われる。
 *
 * env の値は Worker のシークレットで、テナントの `line_accounts` とは別の置き場所に
 * ある。管理画面からトークンを更新できるのは `line_accounts` だけなので、トークンを
 * 回転させると2つの値が食い違い、**同じテナントの中で「LIFF もインサイトも直ったのに
 * 送信だけ 500」という切り分けづらい壊れ方**をする（2026-08-24 に実際に起きた）。
 *
 * 有効なアカウントが1本しか無いテナントでは、どれを使うかに曖昧さが無い。その場合は
 * `line_accounts` を正として env を無視することで、この食い違い自体を消す。
 * 複数ある場合は推測すると別アカウントの名前で送信してしまうので、従来どおり env を
 * 返して呼び出し側の文脈解決に委ねる。
 *
 * D1 が読めないときは env にフォールバックする — ここは送信経路の入口なので、
 * throw すると呼び出し元がまとめて 500 になる。
 */
export async function resolveDefaultAccessToken(
  db: D1Database,
  envAccessToken: string,
): Promise<string> {
  const account = await resolveDefaultLineAccount(db);
  return account?.channel_access_token || envAccessToken;
}

/**
 * `resolveDefaultAccessToken` の実体。トークンだけでなく**行そのもの**を返す。
 *
 * 呼び出し側がアカウント ID も必要とする場面があるため分けてある。たとえばシナリオの
 * 初回プッシュは、送信トークンと**同じアカウント**をリンク装飾（`decorateForFriendPush`）
 * にも渡さないと、「正しいチャネルから送られたのに LIFF リンクだけ持ち主不明」という
 * ちぐはぐな状態になる（Codex review round 1 の指摘）。トークンだけ解決して ID を
 * 取りこぼすと、その友だちはグローバルの LIFF 同意画面に飛ばされる。
 *
 * 有効なアカウントが「ちょうど1本」のときだけ行を返す。0本・複数本・D1 障害では null。
 */
export async function resolveDefaultLineAccount(db: D1Database): Promise<LineAccount | null> {
  try {
    // LIMIT 2 で足りる: 「ちょうど1本か」だけ分かればよい。
    const result = await db
      .prepare(
        `SELECT * FROM line_accounts
          WHERE is_active = 1 AND channel_access_token IS NOT NULL AND channel_access_token <> ''
          LIMIT 2`,
      )
      .all<LineAccount>();
    const rows = result?.results ?? [];
    if (rows.length === 1 && rows[0]?.channel_access_token) {
      return rows[0];
    }
  } catch {
    // null を返す（呼び出し側が env へフォールバックする）
  }
  return null;
}

export async function getLineAccountByChannelId(
  db: D1Database,
  channelId: string,
): Promise<LineAccount | null> {
  return db
    .prepare(`SELECT * FROM line_accounts WHERE channel_id = ?`)
    .bind(channelId)
    .first<LineAccount>();
}

export type UpdateLineAccountInput = Partial<
  Pick<
    LineAccount,
    | 'name'
    | 'channel_access_token'
    | 'channel_secret'
    | 'login_channel_id'
    | 'login_channel_secret'
    | 'liff_id'
    | 'is_active'
    | 'token_expires_at'
    | 'og_site_name'
    | 'og_default_image_url'
    | 'og_default_description'
  >
>;

export async function updateLineAccount(
  db: D1Database,
  id: string,
  updates: UpdateLineAccountInput,
): Promise<LineAccount | null> {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.name !== undefined) {
    fields.push('name = ?');
    values.push(updates.name);
  }
  if (updates.channel_access_token !== undefined) {
    fields.push('channel_access_token = ?');
    values.push(updates.channel_access_token);
  }
  if (updates.channel_secret !== undefined) {
    fields.push('channel_secret = ?');
    values.push(updates.channel_secret);
  }
  if (updates.login_channel_id !== undefined) {
    fields.push('login_channel_id = ?');
    values.push(updates.login_channel_id);
  }
  if (updates.login_channel_secret !== undefined) {
    fields.push('login_channel_secret = ?');
    values.push(updates.login_channel_secret);
  }
  if (updates.liff_id !== undefined) {
    fields.push('liff_id = ?');
    values.push(updates.liff_id);
  }
  if (updates.is_active !== undefined) {
    fields.push('is_active = ?');
    values.push(updates.is_active);
  }
  if (updates.token_expires_at !== undefined) {
    fields.push('token_expires_at = ?');
    values.push(updates.token_expires_at);
  }
  if (updates.og_site_name !== undefined) {
    fields.push('og_site_name = ?');
    values.push(updates.og_site_name);
  }
  if (updates.og_default_image_url !== undefined) {
    fields.push('og_default_image_url = ?');
    values.push(updates.og_default_image_url);
  }
  if (updates.og_default_description !== undefined) {
    fields.push('og_default_description = ?');
    values.push(updates.og_default_description);
  }

  if (fields.length === 0) return getLineAccountById(db, id);

  fields.push('updated_at = ?');
  values.push(jstNow());
  values.push(id);

  await db
    .prepare(`UPDATE line_accounts SET ${fields.join(', ')} WHERE id = ?`)
    .bind(...values)
    .run();

  return getLineAccountById(db, id);
}

// line_accounts を参照し、行が残っていると外部キーで削除が止まる利用者データ
// （ON DELETE CASCADE / SET NULL の表は含めない。traffic_pools は下で別に扱う）。
const DELETE_BLOCKING_REFERENCES: ReadonlyArray<readonly [table: string, column: string, label: string]> = [
  ['friends', 'line_account_id', '友だち'],
  ['bookings', 'line_account_id', '予約'],
  ['menus', 'line_account_id', '予約メニュー'],
  ['staff', 'line_account_id', '予約の担当者'],
  ['events', 'line_account_id', 'イベント'],
  ['event_bookings', 'line_account_id', 'イベント予約'],
  ['webinars', 'account_id', 'ウェビナー'],
  ['affiliate_links', 'line_account_id', 'アフィリエイトリンク'],
  ['affiliate_offers', 'line_account_id', 'アフィリエイト案件'],
  ['live_games', 'account_id', 'ライブゲーム'],
  ['live_game_identities', 'account_id', 'ライブゲームの参加記録'],
  ['six_games', 'account_id', 'カードゲーム'],
];

// プールの代表は今まで外部キーで必ず削除が止まっていた。削除できるようにする場合は、
// 連鎖で消える・指定が外れる設定が残っていないことも確かめる（代表でないアカウントの挙動は変えない）。
const POOL_OWNER_EXTRA_REFERENCES: typeof DELETE_BLOCKING_REFERENCES = [
  ['rich_menu_groups', 'account_id', 'リッチメニュー'],
  ['tracked_links', 'line_account_id', '計測リンク'],
];

// 登録 API（POST /api/line-accounts）が最初のアカウントで作る main プールの名前。
const AUTO_MAIN_POOL_NAME = 'メインプール';

export type DeleteLineAccountResult =
  | { deleted: true }
  | { deleted: false; blockers: string[] };

/**
 * アカウントを削除する。利用者データが残っている場合は何も変えず、残っている物の名前を返す。
 *
 * 登録 API は新しいアカウントを自動で流入プールに入れ、最初の1本は main プールの
 * 代表（traffic_pools.active_account_id、外部キー）になる。これを片付けないと、
 * 登録しただけのアカウントも削除できない。
 *  - プールに他のアカウントがいれば、代表をそちらへ移す。
 *  - 自動作成の main プールで、テナント最後のアカウント、かつ流入経路が紐付いて
 *    いなければプールを消す（次の登録時に作り直される）。
 *  - それ以外は利用者の設定なので消さずに止める。
 */
export async function deleteLineAccount(
  db: D1Database,
  id: string,
): Promise<DeleteLineAccountResult> {
  const pools = await db
    .prepare(`SELECT id, slug, name, is_active, created_at, updated_at FROM traffic_pools WHERE active_account_id = ?`)
    .bind(id)
    .all<{ id: string; slug: string; name: string; is_active: number; created_at: string; updated_at: string }>();

  const blockers: string[] = [];
  const references = pools.results.length > 0
    ? [...DELETE_BLOCKING_REFERENCES, ...POOL_OWNER_EXTRA_REFERENCES]
    : DELETE_BLOCKING_REFERENCES;
  // 古いスキーマに無い表は、参照も無い（書き込み時の再確認からも外す）。
  const missing = new Set<string>();
  const hasRow = async (table: string, sql: string, params: unknown[]): Promise<boolean> => {
    try {
      return Boolean(await db.prepare(sql).bind(...params).first());
    } catch (err) {
      if (!/no such (table|column)/i.test(err instanceof Error ? err.message : String(err))) throw err;
      missing.add(table);
      return false;
    }
  };
  for (const [table, column, label] of references) {
    if (await hasRow(table, `SELECT 1 AS found FROM ${table} WHERE ${column} = ? LIMIT 1`, [id])) blockers.push(label);
  }

  // 配信の送信元には外部キーが無い。今回消せるようになった代表アカウントで、
  // 予約中・送信中の配信が送信元を失わないように止める。最後のアカウントを消すと、送信元未指定の配信が
  // 旧設定（環境変数のトークン）で送られうるので、それも止める。
  let PENDING_BROADCAST = `SELECT 1 AS found FROM broadcasts
          WHERE status IN ('scheduled', 'sending')
            AND (line_account_id = ?
              OR EXISTS (SELECT 1 FROM json_each(broadcasts.account_ids) WHERE value = ?)
              OR (line_account_id IS NULL AND NOT EXISTS (SELECT 1 FROM line_accounts WHERE id != ?)))
          LIMIT 1`;
  let pendingParams = [id, id, id];
  if (pools.results.length > 0) {
    let pending: boolean;
    try {
      pending = Boolean(await db.prepare(PENDING_BROADCAST).bind(...pendingParams).first());
    } catch (err) {
      if (!/no such column: (broadcasts\.)?account_ids/i.test(err instanceof Error ? err.message : String(err))) {
        pending = await hasRow('broadcasts', PENDING_BROADCAST, pendingParams);
      } else {
        // 複数送信先の列が無い古いスキーマでも、送信元の列の確認は外さない。
        PENDING_BROADCAST = PENDING_BROADCAST.replace(/\s+OR EXISTS \(SELECT 1 FROM json_each[^\n]*/, '');
        pendingParams = [id, id];
        pending = await hasRow('broadcasts', PENDING_BROADCAST, pendingParams);
      }
    }
    if (pending) blockers.push('予約中・送信中の配信');
  }

  // 登録時のプール作成が失敗すると、最後の1本でも代表でないことがある。その場合も
  // 送信元未指定の配信は同じ理由で止める。
  const SENDERLESS_BROADCAST = `SELECT 1 AS found FROM broadcasts
          WHERE status IN ('scheduled', 'sending') AND line_account_id IS NULL
            AND EXISTS (SELECT 1 FROM line_accounts WHERE id = ?)
            AND NOT EXISTS (SELECT 1 FROM line_accounts WHERE id != ?)
          LIMIT 1`;
  if (pools.results.length === 0 && (await hasRow('broadcasts', SENDERLESS_BROADCAST, [id, id]))) {
    blockers.push('予約中・送信中の配信');
  }

  // 代表アカウントの変更・削除と同じ1回の書き込みの中で、外部キーが守らない参照
  // （リッチメニューの連鎖削除・計測リンクの紐付け外れ・配信予約）を再確認する。
  // 全ての文に同じ条件を付けるので、確認後に増えた場合は何も変わらない。
  const guardParts: string[] = [];
  const guardParams: string[] = [];
  const addGuard = (table: string, sql: string, params: string[]) => {
    if (missing.has(table)) return;
    guardParts.push(`NOT EXISTS (${sql})`);
    guardParams.push(...params);
  };
  if (pools.results.length > 0) {
    addGuard('rich_menu_groups', `SELECT 1 FROM rich_menu_groups WHERE account_id = ?`, [id]);
    addGuard('tracked_links', `SELECT 1 FROM tracked_links WHERE line_account_id = ?`, [id]);
    addGuard('broadcasts', PENDING_BROADCAST.replace(/\s+LIMIT 1$/, ''), pendingParams);
  } else {
    addGuard('broadcasts', SENDERLESS_BROADCAST.replace(/\s+LIMIT 1$/, ''), [id, id]);
  }
  const guard = guardParts.length > 0 ? ` AND ${guardParts.join(' AND ')}` : '';

  // 移し先は、書き込みの文の中で選び直す（確認後に無効化・脱退されても古い候補を使わない）。
  const CANDIDATE = `SELECT pa.line_account_id FROM pool_accounts pa
           JOIN line_accounts la ON la.id = pa.line_account_id
          WHERE pa.pool_id = traffic_pools.id AND pa.line_account_id != ? AND pa.is_active = 1 AND la.is_active = 1
          ORDER BY pa.created_at ASC LIMIT 1`;

  const statements: D1PreparedStatement[] = [];
  for (const pool of pools.results) {
    const next = await db
      .prepare(
        // 無効なアカウントを代表にすると流入リンクが使えなくなるので、有効なものだけ。
        CANDIDATE.replace('traffic_pools.id', '?'),
      )
      .bind(pool.id, id)
      .first<{ line_account_id: string }>();
    if (next) {
      statements.push(
        db
          .prepare(
            // updated_at は触らない（利用者の編集と区別し、自動作成のままの印にする）。
            `UPDATE traffic_pools SET active_account_id = (${CANDIDATE})
              WHERE id = ? AND active_account_id = ? AND EXISTS (${CANDIDATE})${guard}`,
          )
          .bind(id, pool.id, id, id, ...guardParams),
      );
      continue;
    }
    // 自動作成のまま手を加えていない main プール（登録 API が作る名前・有効・未更新）
    // だけを片付ける。名前や稼働状態を変えたプールは利用者の設定なので消さない。
    const autoCreated =
      pool.slug === 'main' && pool.name === AUTO_MAIN_POOL_NAME && pool.is_active === 1 && pool.created_at === pool.updated_at;
    const inUse =
      !autoCreated ||
      (await db.prepare(`SELECT 1 AS found FROM line_accounts WHERE id != ? LIMIT 1`).bind(id).first()) ||
      (await db.prepare(`SELECT 1 AS found FROM entry_routes WHERE pool_id = ? LIMIT 1`).bind(pool.id).first());
    if (inUse) blockers.push(`流入プール「${pool.name}」`);
    else {
      // 確認後に流入経路や別アカウントが増えた場合は消さない。プールが残れば
      // 下の削除が外部キーで失敗し、全体が戻る。
      statements.push(
        db
          .prepare(
            `DELETE FROM traffic_pools
              WHERE id = ? AND active_account_id = ?
                AND slug = 'main' AND name = ? AND is_active = 1 AND created_at = updated_at
                AND NOT EXISTS (SELECT 1 FROM entry_routes WHERE pool_id = traffic_pools.id)
                AND NOT EXISTS (SELECT 1 FROM line_accounts WHERE id != ?)${guard}`,
          )
          .bind(pool.id, id, AUTO_MAIN_POOL_NAME, id, ...guardParams),
      );
    }
  }

  if (blockers.length > 0) return { deleted: false, blockers };

  statements.push(db.prepare(`DELETE FROM line_accounts WHERE id = ?${guard}`).bind(id, ...guardParams));
  // batch は1つのトランザクション。削除が失敗すればプールの変更も戻る。
  const results = await db.batch(statements);
  // 0件でもアカウントが無ければ、同時に走った別の削除が先に終えただけなので成功扱い。
  if (
    results[results.length - 1]?.meta?.changes === 0 &&
    (await db.prepare(`SELECT 1 AS found FROM line_accounts WHERE id = ?`).bind(id).first())
  ) {
    // 確認のあとに参照が増えた。全ての文が同じ条件を持つので、何も変わっていない。
    return { deleted: false, blockers: ['直前に追加されたデータ（リッチメニュー・計測リンク・配信予約のいずれか）'] };
  }
  return { deleted: true };
}

export interface UpdateLineAccountFieldsInput {
  country?: string | null;
  role?: string | null;
  isActive?: boolean;
  loginChannelId?: string | null;
  loginChannelSecret?: string | null;
  liffId?: string | null;
  ogSiteName?: string | null;
  ogDefaultImageUrl?: string | null;
  ogDefaultDescription?: string | null;
}

export async function updateLineAccountFields(
  db: D1Database,
  id: string,
  input: UpdateLineAccountFieldsInput,
): Promise<LineAccount | null> {
  const sets: string[] = [];
  const binds: unknown[] = [];

  if (input.country !== undefined) {
    sets.push('country = ?');
    binds.push(input.country); // empty string normalization happens at the route layer
  }
  if (input.role !== undefined) {
    sets.push('role = ?');
    binds.push(input.role);
  }
  if (input.isActive !== undefined) {
    sets.push('is_active = ?');
    binds.push(input.isActive ? 1 : 0);
  }
  if (input.loginChannelId !== undefined) {
    sets.push('login_channel_id = ?');
    binds.push(input.loginChannelId);
  }
  if (input.loginChannelSecret !== undefined) {
    sets.push('login_channel_secret = ?');
    binds.push(input.loginChannelSecret);
  }
  if (input.liffId !== undefined) {
    sets.push('liff_id = ?');
    binds.push(input.liffId);
  }
  if (input.ogSiteName !== undefined) {
    sets.push('og_site_name = ?');
    binds.push(input.ogSiteName);
  }
  if (input.ogDefaultImageUrl !== undefined) {
    sets.push('og_default_image_url = ?');
    binds.push(input.ogDefaultImageUrl);
  }
  if (input.ogDefaultDescription !== undefined) {
    sets.push('og_default_description = ?');
    binds.push(input.ogDefaultDescription);
  }

  if (sets.length === 0) {
    return getLineAccountById(db, id);
  }

  sets.push('updated_at = ?');
  binds.push(jstNow());
  binds.push(id);

  await db
    .prepare(`UPDATE line_accounts SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...binds)
    .run();

  return getLineAccountById(db, id);
}

export async function updateLineAccountOrder(
  db: D1Database,
  ordered: Array<{ id: string; displayOrder: number }>,
): Promise<void> {
  if (ordered.length === 0) return;

  const now = jstNow();
  const stmts = ordered.map(({ id, displayOrder }) =>
    db.prepare(`UPDATE line_accounts SET display_order = ?, updated_at = ? WHERE id = ?`)
      .bind(displayOrder, now, id),
  );

  // db.batch is atomic on D1; if any UPDATE fails, none commit.
  await db.batch(stmts);
}
