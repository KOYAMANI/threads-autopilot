-- Threads へ公開を送った時刻（応答を受け取って result_ids_json に保存したら NULL に戻す）。
-- 残ったままの行は「公開できたか分からない」状態。再開時は投稿し直さず、まず Threads の一覧で確かめる（DECISIONS 2026-12-17）。
ALTER TABLE queue ADD COLUMN publish_started_at TEXT;
