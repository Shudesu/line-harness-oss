# サロン予約の取消通知: 処理量の設計メモ

対象は、管理画面で確定済み予約を取り消したときの LINE 通知 (`PATCH /api/booking/admin/requests/:id`, `action: "cancel"`)。
書式は [cloudflare-cost-review.md](cloudflare-cost-review.md) に従う。

```text
処理の入口・利用者/テナント数・頻度：
  スタッフの取消操作 1 回につき通知 1 回。テナント数・取消頻度は未測定。
1操作のSQL回数 × 対象行数（read/write）・索引の根拠：
  追加は SELECT 1 回、write 0。bookings / menus / staff / line_accounts / friends を主キーで 1 行ずつ引く
  （ローカル SQLite の EXPLAIN QUERY PLAN は 5 表すべて SEARCH ... (id=?)）。
同時実行・再試行/ポーリングの上限と、日次の呼出し回数：
  状態の条件付き UPDATE に成功した 1 リクエストだけが通知する。自動再試行・ポーリング・Cron はない。
  日次の呼出し回数は取消件数と同じ（未測定）。
無関係な履歴／本人履歴／人数／頻度が各100倍・1000倍になる場合：
  履歴と人数が増えても主キー検索のまま。取消頻度が 100 倍・1000 倍なら SELECT と LINE push も同じ倍率で増える。
Workers request/CPU と D1 rows の測定値・仮定・共有無料枠：
  Workers の request は増えない。CPU と D1 rows_read は未測定（仮定: 1 回あたり主キー検索 5 件分）。
実際の関数を通るテスト・悪い実装が失敗する証拠：
  apps/worker/src/routes/booking-meet-cancel.test.ts（取消の再送で 2 通目が出ない / 承認の同期中に取り消すと確定通知を送らない）。
  処理量を測る性能テストは追加していない。
```
