-- 毎分の cron が「この1分の間に期限の来る予約」を探すため（DECISIONS 2026-12-17）
CREATE INDEX IF NOT EXISTS idx_queue_status_scheduled ON queue(status, scheduled_at);
