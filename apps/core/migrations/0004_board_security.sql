CREATE TABLE board_sessions (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_seen TEXT, revoked_at TEXT);
CREATE TABLE card_nonces (nonce_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES board_sessions(id), card_kind TEXT NOT NULL, card_id TEXT NOT NULL, action_digest TEXT NOT NULL, issued_at TEXT NOT NULL, used_at TEXT, confirm_method TEXT);
ALTER TABLE tickets ADD COLUMN accepted_at TEXT;
ALTER TABLE tickets ADD COLUMN accepted_session TEXT;
