-- 紹介コード（DECISIONS 2026-12-08）。登録には紹介コードが要る。
-- 1つのコードを何人でも使える。止めるときは revoked_at を入れる。
CREATE TABLE invite_codes (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,          -- 登録画面で打つ文字（大文字で持つ。照合は大文字にそろえて）
  label TEXT NOT NULL,                -- 管理用の名前（登録する人には見せない）
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
ALTER TABLE users ADD COLUMN invite_code_id TEXT;

INSERT INTO invite_codes (id, code, label, created_at, revoked_at) VALUES
  ('invite-consul', 'CONSUL-FC7XWN', 'コンサル生', '2026-12-08T00:00:00.000Z', NULL),
  ('invite-yama',   'YAMA-9V3CSF',   'やま大国',   '2026-12-08T00:00:00.000Z', NULL);

-- 今いる人にも付ける。2026-11-22（日本時間）より前に登録した人はコンサル生、それ以降はやま大国
UPDATE users SET invite_code_id =
  CASE WHEN created_at < '2026-11-21T15:00:00.000Z' THEN 'invite-consul' ELSE 'invite-yama' END
  WHERE invite_code_id IS NULL;

-- 昔の招待用に発行して、まだ誰も使っていないライセンスキーは消す（ユーザー指示）
DELETE FROM licenses WHERE status = 'unused';
