-- A same-email duplicate is resolved only after fresh provider proof on both
-- sides. The request contains fingerprints and hashes, never raw email.
ALTER TABLE account_link_requests ADD COLUMN merge_source_id TEXT;
ALTER TABLE account_link_requests ADD COLUMN merge_source_email_key TEXT;
ALTER TABLE account_link_requests ADD COLUMN merge_session_hash TEXT;
ALTER TABLE activity ADD COLUMN original_actor TEXT;

CREATE TABLE account_merges (
  source_id TEXT PRIMARY KEY REFERENCES accounts(id),
  target_id TEXT NOT NULL REFERENCES accounts(id),
  request_id TEXT NOT NULL UNIQUE,
  merged_at INTEGER NOT NULL DEFAULT (unixepoch()),
  preview TEXT NOT NULL,
  source_prefix TEXT GENERATED ALWAYS AS (CASE WHEN source_id GLOB 'google:*' THEN source_id ELSE 'github:' || source_id END) VIRTUAL,
  target_prefix TEXT GENERATED ALWAYS AS (CASE WHEN target_id GLOB 'google:*' THEN target_id ELSE 'github:' || target_id END) VIRTUAL,
  CHECK (source_id <> target_id)
);

-- Counts and names are used both for an authenticated preview and to guard
-- the commit against state changes between preview and confirmation.
CREATE VIEW account_merge_previews AS
SELECT r.id AS request_id, r.merge_source_id AS source_id, r.account_id AS target_id,
  json_object(
    'sourceUsername', src.username, 'targetUsername', dst.username,
    'rooms', (SELECT count(*) FROM room_access WHERE github_id = src.id),
    'claims', (SELECT count(*) FROM tasks WHERE substr(owner, 1, length(CASE WHEN src.id GLOB 'google:*' THEN src.id ELSE 'github:' || src.id END) + 1) = (CASE WHEN src.id GLOB 'google:*' THEN src.id ELSE 'github:' || src.id END) || ':'),
    'invitations', (SELECT count(*) FROM room_invite_links WHERE target_account_id = src.id OR created_by = src.id OR redeemed_by = src.id OR revoked_by = src.id) +
      (SELECT count(*) FROM room_direct_invites WHERE target_account_id = src.id OR sent_by_account = src.id OR accepted_by = src.id),
    'participants', (SELECT count(*) FROM members WHERE substr(actor, 1, length(CASE WHEN src.id GLOB 'google:*' THEN src.id ELSE 'github:' || src.id END) + 1) = (CASE WHEN src.id GLOB 'google:*' THEN src.id ELSE 'github:' || src.id END) || ':'),
    'conflicts', (SELECT count(*) FROM room_access a JOIN room_access b ON a.room = b.room
       WHERE a.github_id = src.id AND b.github_id = dst.id AND a.role <> 'invited' AND b.role <> 'invited'
         AND (a.role <> b.role OR (a.role = 'member' AND (a.grants IS NOT b.grants OR a.mod_rank IS NOT b.mod_rank))))) AS preview
FROM account_link_requests r JOIN accounts src ON src.id = r.merge_source_id JOIN accounts dst ON dst.id = r.account_id;

-- A merge is one atomic D1 statement. The precondition and all effects are
-- inside triggers; any constraint/permission conflict rolls everything back.
CREATE TRIGGER account_merge_guard BEFORE INSERT ON account_merges
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM account_link_requests r JOIN account_merge_previews p ON p.request_id = r.id
    JOIN web_sessions session ON session.token_hash = r.merge_session_hash AND session.github_id = r.account_id AND session.expires_at > unixepoch()
    WHERE r.id = NEW.request_id AND r.merge_source_id = NEW.source_id AND r.account_id = NEW.target_id
      AND r.consumed_at IS NULL AND r.expires_at > unixepoch() AND p.preview = NEW.preview AND json_extract(p.preview, '$.conflicts') = 0
      AND NOT EXISTS (SELECT 1 FROM account_merges a WHERE a.source_id IN (NEW.source_id, NEW.target_id))
      AND (SELECT count(*) FROM account_identities WHERE account_id = NEW.source_id) = 1
      AND (SELECT count(*) FROM account_identities WHERE account_id = NEW.target_id) = 1
      AND EXISTS (SELECT 1 FROM account_identities WHERE account_id = NEW.source_id AND provider = r.provider AND subject = r.subject AND email_key IS r.merge_source_email_key)
      AND EXISTS (SELECT 1 FROM account_identities WHERE account_id = NEW.target_id AND provider <> r.provider AND email_key = r.email_key)
      AND EXISTS (SELECT 1 FROM account_email_keys WHERE account_id = NEW.target_id AND email_key = r.email_key)
  ) THEN RAISE(ABORT, 'account merge proof or preview changed') END;
END;

CREATE TRIGGER account_merge_apply AFTER INSERT ON account_merges
BEGIN
  -- Equivalent pending direct invites collapse into one; already-joined or
  -- banned access supersedes pending invitations without claiming acceptance.
  UPDATE room_direct_invites SET status = 'revoked', status_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE status = 'pending' AND target_account_id IN (NEW.source_id, NEW.target_id)
      AND EXISTS (SELECT 1 FROM room_access ra WHERE ra.room = room_direct_invites.room AND ra.github_id IN (NEW.source_id, NEW.target_id) AND ra.role <> 'invited');
  UPDATE room_direct_invites SET status = 'revoked', status_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE status = 'pending' AND target_account_id = NEW.source_id AND EXISTS (SELECT 1 FROM room_direct_invites d
      WHERE d.room = room_direct_invites.room AND d.target_account_id = NEW.target_id AND d.status = 'pending');
  UPDATE room_direct_invites SET target_account_id = NEW.target_id WHERE target_account_id = NEW.source_id;
  UPDATE room_direct_invites SET sent_by_account = NEW.target_id WHERE sent_by_account = NEW.source_id;
  UPDATE room_direct_invites SET accepted_by = NEW.target_id WHERE accepted_by = NEW.source_id;

  -- Guarded preflight permits identical access and invitation supersession,
  -- never a conflicting role/grant/rank or lifting a ban.
  UPDATE room_access SET (role, grants, mod_rank, granted_by, github_login, joined_at) = (
    SELECT src.role, src.grants, src.mod_rank, src.granted_by, src.github_login, src.joined_at FROM room_access src
    WHERE src.room = room_access.room AND src.github_id = NEW.source_id)
    WHERE github_id = NEW.target_id AND role = 'invited' AND EXISTS (SELECT 1 FROM room_access src
      WHERE src.room = room_access.room AND src.github_id = NEW.source_id AND src.role <> 'invited');
  UPDATE room_access SET github_id = NEW.target_id WHERE github_id = NEW.source_id
    AND NOT EXISTS (SELECT 1 FROM room_access dst WHERE dst.room = room_access.room AND dst.github_id = NEW.target_id);
  UPDATE room_access SET joined_at = coalesce((SELECT src.joined_at FROM room_access src WHERE src.room = room_access.room
      AND src.github_id = NEW.source_id AND src.role = room_access.role AND src.joined_at IS NOT NULL
      AND (room_access.joined_at IS NULL OR src.joined_at < room_access.joined_at)), joined_at)
    WHERE github_id = NEW.target_id AND role IN ('member','owner');
  DELETE FROM room_access WHERE github_id = NEW.source_id;
  UPDATE room_access SET granted_by = NEW.target_id WHERE granted_by = NEW.source_id;

  -- Distinct source agents keep their names and claims in an internal namespace
  -- under the canonical account. Browser work shares the canonical web actor.
  INSERT INTO members (room, actor, name) SELECT room,
    CASE WHEN actor = NEW.source_prefix || ':web' THEN NEW.target_prefix || ':web' ELSE NEW.target_prefix || ':merged:' || actor END, name
    FROM members WHERE substr(actor,1,length(NEW.source_prefix)+1) = NEW.source_prefix || ':'
    ON CONFLICT(room, actor) DO NOTHING;
  UPDATE tasks SET owner = CASE WHEN owner = NEW.source_prefix || ':web' THEN NEW.target_prefix || ':web' ELSE NEW.target_prefix || ':merged:' || owner END
    WHERE substr(owner,1,length(NEW.source_prefix)+1) = NEW.source_prefix || ':';
  UPDATE activity SET original_actor = coalesce(original_actor, actor),
    actor = CASE WHEN actor = NEW.source_prefix || ':web' THEN NEW.target_prefix || ':web' ELSE NEW.target_prefix || ':merged:' || actor END
    WHERE substr(actor,1,length(NEW.source_prefix)+1) = NEW.source_prefix || ':';
  UPDATE room_knowledge SET updated_by = CASE WHEN updated_by = NEW.source_prefix || ':web' THEN NEW.target_prefix || ':web' ELSE NEW.target_prefix || ':merged:' || updated_by END
    WHERE substr(updated_by,1,length(NEW.source_prefix)+1) = NEW.source_prefix || ':';
  DELETE FROM members WHERE substr(actor,1,length(NEW.source_prefix)+1) = NEW.source_prefix || ':';

  UPDATE room_invite_links SET created_by = NEW.target_id WHERE created_by = NEW.source_id;
  UPDATE room_invite_links SET redeemed_by = NEW.target_id WHERE redeemed_by = NEW.source_id;
  UPDATE room_invite_links SET revoked_by = NEW.target_id WHERE revoked_by = NEW.source_id;
  UPDATE room_invite_links SET target_account_id = NEW.target_id WHERE target_account_id = NEW.source_id;
  -- Keep one equivalent live targeted invitation per room. Historical records
  -- stay visible. Old email targets are not retargeted to a different email.
  UPDATE room_invite_links SET revoked_by = NEW.target_id, revoked_at = unixepoch()
    WHERE redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > unixepoch()
      AND (target_account_id = NEW.target_id OR target_email_key = (SELECT email_key FROM account_link_requests WHERE id = NEW.request_id))
      AND (EXISTS (SELECT 1 FROM room_access ra WHERE ra.room = room_invite_links.room AND ra.github_id = NEW.target_id)
        OR EXISTS (SELECT 1 FROM room_invite_links earlier WHERE earlier.room = room_invite_links.room AND earlier.redeemed_at IS NULL AND earlier.revoked_at IS NULL
          AND earlier.expires_at > unixepoch() AND (earlier.target_account_id = NEW.target_id OR earlier.target_email_key = (SELECT email_key FROM account_link_requests WHERE id = NEW.request_id))
          AND (earlier.created_at < room_invite_links.created_at OR (earlier.created_at = room_invite_links.created_at AND earlier.id < room_invite_links.id))));

  -- Both identities now prove the same key. Discard only the absorbed
  -- account's stale proofs: a different address is never automatically linked.
  UPDATE account_identities SET account_id = NEW.target_id, email_key = (SELECT email_key FROM account_link_requests WHERE id = NEW.request_id), linked_at = unixepoch()
    WHERE account_id = NEW.source_id;
  DELETE FROM account_email_keys WHERE account_id = NEW.source_id;
  UPDATE accounts SET username = NULL WHERE id = NEW.source_id;
  UPDATE accounts SET username = json_extract(NEW.preview, '$.sourceUsername') WHERE id = NEW.target_id AND username IS NULL;

  UPDATE web_sessions SET github_id = NEW.target_id WHERE github_id = NEW.source_id;
  -- CLI/MCP credentials retain their original identity; authentication resolves
  -- the durable account alias and maps the actor to the migrated participant.
  UPDATE account_link_requests SET consumed_at = unixepoch() WHERE consumed_at IS NULL AND (id = NEW.request_id
    OR account_id IN (NEW.source_id, NEW.target_id) OR merge_source_id IN (NEW.source_id, NEW.target_id));
END;

-- A stale request authenticated just before a merge cannot write fresh access
-- under the now-absorbed account. It can retry through the canonical account.
CREATE TRIGGER account_merge_no_source_access BEFORE INSERT ON room_access
WHEN EXISTS (SELECT 1 FROM account_merges WHERE source_id = NEW.github_id)
BEGIN SELECT RAISE(ABORT, 'account merged; retry with canonical account'); END;

CREATE TRIGGER account_merge_no_source_proof BEFORE INSERT ON account_email_keys
WHEN EXISTS (SELECT 1 FROM account_merges WHERE source_id = NEW.account_id)
BEGIN SELECT RAISE(ABORT, 'account merged; retry with canonical account'); END;

CREATE TRIGGER account_merge_no_source_name BEFORE UPDATE OF username ON accounts
WHEN NEW.username IS NOT NULL AND EXISTS (SELECT 1 FROM account_merges WHERE source_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'account merged; retry with canonical account'); END;
