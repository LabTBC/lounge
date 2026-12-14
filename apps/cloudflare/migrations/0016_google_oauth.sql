-- Bind each short-lived browser sign-in request to the selected identity
-- provider. Existing rows predate the choice and were necessarily GitHub.
ALTER TABLE web_logins ADD COLUMN provider TEXT NOT NULL DEFAULT 'github'
  CHECK (provider IN ('github', 'google'));
