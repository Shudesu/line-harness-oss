-- スケジューラのアイドル判定（scheduler-probe.ts）の照会が、表を全部読まずに
-- 索引だけで答えを出すための索引。追加のみ（行や列は変えない）。
CREATE INDEX IF NOT EXISTS idx_scenarios_due_epoch ON friend_scenarios(julianday(next_delivery_at))
  WHERE status='active' AND next_delivery_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_webinar_config_active ON webinar_followup_configs(is_active, webinar_id);
CREATE INDEX IF NOT EXISTS idx_line_accounts_active ON line_accounts(is_active, id);
CREATE INDEX IF NOT EXISTS idx_reminders_active ON reminders(is_active, id);
CREATE INDEX IF NOT EXISTS idx_friend_reminders_due ON friend_reminders(reminder_id, julianday(target_date)) WHERE status='active';
