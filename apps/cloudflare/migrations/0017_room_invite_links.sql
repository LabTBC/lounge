-- One-time bearer invitation links. Only the SHA-256 hash of the bearer
-- token is stored: the raw token is returned once at creation and is never
-- persisted, logged, or journaled. Redeemed and revoked rows are retained
-- for audit; there is deliberately no email column.
CREATE TABLE room_invite_links (
  id TEXT PRIMARY KEY,
  room TEXT NOT NULL REFERENCES rooms(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  redeemed_by TEXT,
  redeemed_at INTEGER,
  revoked_by TEXT,
  revoked_at INTEGER,
  CHECK ((redeemed_by IS NULL) = (redeemed_at IS NULL)),
  CHECK ((revoked_by IS NULL) = (revoked_at IS NULL)),
  CHECK (redeemed_at IS NULL OR revoked_at IS NULL)
);
CREATE INDEX room_invite_links_room ON room_invite_links(room, created_at DESC);
CREATE INDEX room_invite_links_active ON room_invite_links(room, expires_at)
  WHERE redeemed_at IS NULL AND revoked_at IS NULL;
