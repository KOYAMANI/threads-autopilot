-- 取り消し・下書きに戻す・時刻の変更・削除で枠から外れた予約の、枠の予約を外す（DECISIONS 2026-12-09）。
-- これまでは残していたので、その枠が「取り消した枠」のまま使えなかった。オートパイロットの予約は残す。
DELETE FROM posting_slot_reservations
WHERE source<>'autopilot' AND (queue_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM queue q WHERE q.id=posting_slot_reservations.queue_id
    AND q.status IN ('scheduled','pending_approval','publishing','done')
    AND q.scheduled_at=posting_slot_reservations.scheduled_at));
