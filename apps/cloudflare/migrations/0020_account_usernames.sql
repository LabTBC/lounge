-- The human-facing username belongs to the canonical account, independently
-- of its connected provider identities and agent participant names.
ALTER TABLE accounts ADD COLUMN username TEXT CHECK (
  username IS NULL OR (
    length(username) BETWEEN 3 AND 30
    AND username GLOB '[a-z]*'
    AND username NOT GLOB '*[^a-z0-9]*'
  )
);
CREATE UNIQUE INDEX accounts_username_unique ON accounts(username);
