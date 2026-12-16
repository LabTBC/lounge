-- Canonical hosted accounts and verified-email linking (expand-only).
--
-- Legacy provider-scoped identifiers keep their stored shape everywhere they
-- already appear (room_access.github_id, lounge_tokens, web_sessions): a
-- GitHub account is its bare numeric ID, a Google account is
-- `google:<urlencoded sub>`. The tables below add a linking layer on top;
-- no legacy column is rewritten and nothing is deleted.
--
-- Plaintext emails are never stored here or anywhere else. Only a versioned
-- HMAC fingerprint (see apps/cloudflare/accounts.ts) of a provider-verified
-- email is recorded, and only when the ACCOUNT_LINK_EMAIL_HMAC_KEY Worker
-- secret is configured. With the secret absent the fingerprint stays NULL
-- and email matching is disabled, which is exactly the pre-linking behavior.

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  login TEXT,
  created_at INTEGER NOT NULL
);

-- One stable provider identity (GitHub numeric ID, Google OIDC `sub`) maps
-- to exactly one canonical account. Google subjects keep the URL-encoded
-- form already used by stored account IDs, so the mapping is byte-stable.
CREATE TABLE account_identities (
  provider TEXT NOT NULL CHECK (provider IN ('github', 'google')),
  subject TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  email_key TEXT,
  linked_at INTEGER,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX account_identities_account ON account_identities(account_id);

-- Current email proofs per canonical account. An identity is linked even if
-- its email later changes; a key is removed only when no identity of the
-- account still proves it. The unique index is the global race guard: one
-- canonical account per fingerprint, so two concurrent resolutions on
-- different providers cannot both claim the same verified email.
CREATE TABLE account_email_keys (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  email_key TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, email_key)
);
CREATE UNIQUE INDEX account_email_keys_lookup ON account_email_keys(email_key);

-- Single-use linking confirmations. A new identity whose verified-email
-- fingerprint matches an existing account enters this flow instead of
-- minting a duplicate account. Only the SHA-256 hash of the browser token
-- is stored; attaching also requires an active session for the target
-- account, so the token alone can never link anything.
CREATE TABLE account_link_requests (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  provider TEXT NOT NULL CHECK (provider IN ('github', 'google')),
  subject TEXT NOT NULL,
  login TEXT,
  email_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX account_link_requests_expires ON account_link_requests(expires_at);

-- Backfill one canonical account per hosted account identifier already
-- referenced by memberships, sessions, or CLI tokens. 1:1 by design: no
-- historical accounts are merged. created_at records when the row was
-- backfilled, not when the person first signed in.
INSERT INTO accounts (id, login, created_at)
  SELECT github_id, MAX(github_login), unixepoch() FROM (
    SELECT github_id, github_login FROM room_access
    UNION ALL
    SELECT github_id, github_login FROM web_sessions
    UNION ALL
    SELECT github_id, github_login FROM lounge_tokens
  )
  WHERE github_id IS NOT NULL AND github_id <> ''
  GROUP BY github_id;

INSERT INTO account_identities (provider, subject, account_id, email_key, linked_at)
  SELECT CASE WHEN id GLOB 'google:*' THEN 'google' ELSE 'github' END,
    CASE WHEN id GLOB 'google:*' THEN substr(id, 8) ELSE id END,
    id, NULL, NULL
  FROM accounts;
