-- 5分ごとのヘルスチェックが「アカウントの直前のログ1件」を
--   SELECT * FROM account_health_logs WHERE line_account_id = ? ORDER BY created_at DESC LIMIT 1
-- で引く。索引が line_account_id だけだと、そのアカウントの全ログを読んで並べ替えるため、
-- 2026-12 の実測で1回約3.8万行・D1 全読み取りの約77%を占め、無料枠の日次上限を超えていた。
-- (line_account_id, created_at) の複合索引にすれば先頭1行だけ読めば済む。
CREATE INDEX IF NOT EXISTS idx_health_logs_account_created
  ON account_health_logs (line_account_id, created_at);

-- 新しい索引が旧索引の役割を包含するので旧索引は外す。
DROP INDEX IF EXISTS idx_health_logs_account;

-- ヘルスログは状態が変わった履歴で、UI は最新50件しか表示しない。
-- 30日より古い行を消して肥大化を止める（docs/wiki/22-Operations.md の運用手順と同じ条件）。
DELETE FROM account_health_logs WHERE created_at < date('now', '-30 days');
