-- Targeted invitations reuse the hashed-token lifecycle of room_invite_links.
-- Existing links have no target and retain their bearer semantics.
-- Targeted token hashes use a separate domain so an older Worker cannot
-- redeem them as untargeted bearer links after rollback.
ALTER TABLE room_invite_links ADD COLUMN target_email_key TEXT;
ALTER TABLE room_invite_links ADD COLUMN target_account_id TEXT CHECK (target_account_id IS NULL OR target_email_key IS NULL);
-- Email labels are encrypted; username labels contain the original username.
ALTER TABLE room_invite_links ADD COLUMN target_label TEXT CHECK ((target_label IS NULL) = (target_email_key IS NULL AND target_account_id IS NULL));
CREATE INDEX room_invite_links_email ON room_invite_links(target_email_key, room)
  WHERE target_email_key IS NOT NULL AND redeemed_at IS NULL AND revoked_at IS NULL;
CREATE INDEX room_invite_links_account ON room_invite_links(target_account_id, room)
  WHERE target_account_id IS NOT NULL AND redeemed_at IS NULL AND revoked_at IS NULL;
