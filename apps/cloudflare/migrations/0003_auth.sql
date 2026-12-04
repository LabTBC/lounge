CREATE TABLE github_device_logins (
  code_hash TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  poll_after INTEGER NOT NULL,
  interval_seconds INTEGER NOT NULL
);

CREATE TABLE lounge_tokens (
  token_hash TEXT PRIMARY KEY,
  github_id TEXT NOT NULL,
  github_login TEXT NOT NULL,
  actor TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
