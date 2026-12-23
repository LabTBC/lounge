-- Durable direct-invite history; room_access remains the membership authority.
CREATE TABLE room_direct_invites (
  id TEXT PRIMARY KEY,
  room TEXT NOT NULL REFERENCES rooms(id),
  target_account_id TEXT,
  target_login TEXT,
  sent_by_account TEXT,
  sent_by_login TEXT,
  sent_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'revoked')),
  status_at TEXT,
  accepted_by TEXT
);
CREATE INDEX room_direct_invites_room ON room_direct_invites(room, sent_at DESC);
CREATE UNIQUE INDEX room_direct_invites_pending ON room_direct_invites(room, target_account_id)
  WHERE status = 'pending';

-- Retain current pending invitations. A prior journal note may establish
-- the sender/time; leave unknown details null rather than guessing.
WITH pending AS (
  SELECT ra.*, row_number() OVER (PARTITION BY ra.room,
    coalesce((SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = ra.github_id), ra.github_id)
    ORDER BY ra.github_id) AS position FROM room_access ra WHERE ra.role = 'invited'
      AND NOT EXISTS (SELECT 1 FROM room_access canonical WHERE canonical.room = ra.room
        AND canonical.github_id = (SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = ra.github_id)
        AND canonical.role IN ('owner', 'member', 'banned'))
)
INSERT INTO room_direct_invites (id, room, target_account_id, target_login, sent_by_login, sent_at, status)
SELECT lower(hex(randomblob(16))), ra.room, ra.github_id, ra.github_login, sent.actor_login, sent.created_at, 'pending'
FROM pending ra LEFT JOIN activity sent ON sent.id = (SELECT id FROM activity
  WHERE room = ra.room AND kind IN ('room_invited', 'room_member_unbanned')
    AND message IN ('Invited @' || ra.github_login, 'Unbanned @' || ra.github_login) COLLATE NOCASE
  ORDER BY id DESC LIMIT 1) WHERE ra.position = 1;

-- Historical explicit revoke records are reliable as display snapshots, but
-- the old journal did not record the target's stable account ID.
INSERT INTO room_direct_invites (id, room, target_login, sent_by_login, sent_at, status, status_at)
SELECT lower(hex(randomblob(16))), revoked.room, substr(revoked.message, length('Revoked invitation for @') + 1),
  sent.actor_login, sent.created_at, 'revoked', revoked.created_at
FROM activity revoked LEFT JOIN activity sent ON sent.id = (SELECT id FROM activity
  WHERE room = revoked.room AND kind = 'room_invited' AND id < revoked.id
    AND message = ('Invited @' || substr(revoked.message, length('Revoked invitation for @') + 1)) COLLATE NOCASE
  ORDER BY id DESC LIMIT 1)
WHERE revoked.kind = 'room_invite_revoked' AND revoked.message LIKE 'Revoked invitation for @%';

-- Recover accepted records only with a current joined account and a matching
-- invitation note before an account-attributed join, with no intervening revoke.
INSERT INTO room_direct_invites (id, room, target_account_id, target_login, sent_by_login, sent_at, status, status_at, accepted_by)
SELECT lower(hex(randomblob(16))), ra.room, ra.github_id, ra.github_login, sent.actor_login, sent.created_at, 'accepted', joined.created_at, ra.github_id
FROM room_access ra JOIN activity sent ON sent.id = (SELECT id FROM activity WHERE room = ra.room AND kind = 'room_invited'
  AND message = ('Invited @' || ra.github_login) COLLATE NOCASE ORDER BY id DESC LIMIT 1)
JOIN activity joined ON joined.id = (SELECT id FROM activity WHERE room = ra.room AND id > sent.id
  AND kind IN ('room_joined', 'room_invite_link_accepted')
  AND substr(actor, 1, length(CASE WHEN ra.github_id GLOB 'google:*' THEN ra.github_id ELSE 'github:' || ra.github_id END) + 1)
    = (CASE WHEN ra.github_id GLOB 'google:*' THEN ra.github_id ELSE 'github:' || ra.github_id END) || ':'
  ORDER BY id LIMIT 1)
WHERE ra.role = 'member' AND NOT EXISTS (SELECT 1 FROM activity boundary WHERE boundary.room = ra.room AND boundary.id > sent.id AND boundary.id < joined.id
  AND boundary.kind IN ('room_invite_revoked', 'room_member_removed', 'room_member_banned', 'room_member_unbanned')
  AND boundary.message IN ('Revoked invitation for @' || ra.github_login, 'Removed @' || ra.github_login,
    'Removed and banned @' || ra.github_login, 'Unbanned @' || ra.github_login) COLLATE NOCASE);

-- Track state transitions even if the Worker is rolled back. An account
-- linking operation may copy a raw GitHub invitation to its canonical
-- account. Such a copy continues the existing history record.
CREATE TRIGGER room_direct_invite_insert AFTER INSERT ON room_access
WHEN NEW.role = 'invited' AND NOT EXISTS (SELECT 1 FROM room_direct_invites d WHERE d.room = NEW.room AND d.status = 'pending'
  AND coalesce((SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = d.target_account_id), d.target_account_id)
    = coalesce((SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = NEW.github_id), NEW.github_id))
BEGIN
  INSERT INTO room_direct_invites (id, room, target_account_id, target_login, sent_at, status)
  VALUES (lower(hex(randomblob(16))), NEW.room, NEW.github_id, NEW.github_login, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'pending');
END;

CREATE TRIGGER room_direct_invite_reinvite AFTER UPDATE OF role ON room_access
WHEN NEW.role = 'invited' AND OLD.role <> 'invited'
BEGIN
  INSERT INTO room_direct_invites (id, room, target_account_id, target_login, sent_at, status)
  VALUES (lower(hex(randomblob(16))), NEW.room, NEW.github_id, NEW.github_login, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'pending')
  ON CONFLICT(room, target_account_id) WHERE status = 'pending' DO NOTHING;
END;

CREATE TRIGGER room_direct_invite_accept AFTER UPDATE OF role ON room_access
WHEN OLD.role = 'invited' AND NEW.role IN ('member', 'owner')
BEGIN
  UPDATE room_direct_invites SET status = 'accepted', status_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), accepted_by = NEW.github_id
  WHERE room = NEW.room AND status = 'pending' AND (target_account_id = NEW.github_id OR EXISTS (
    SELECT 1 FROM account_identities WHERE provider = 'github' AND subject = target_account_id AND account_id = NEW.github_id));
END;

CREATE TRIGGER room_direct_invite_ban AFTER UPDATE OF role ON room_access
WHEN OLD.role = 'invited' AND NEW.role = 'banned'
BEGIN
  UPDATE room_direct_invites SET status = 'revoked', status_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE room = NEW.room AND status = 'pending' AND (target_account_id = NEW.github_id OR EXISTS (
    SELECT 1 FROM account_identities WHERE provider = 'github' AND subject = target_account_id AND account_id = NEW.github_id));
END;

CREATE TRIGGER room_direct_invite_delete AFTER DELETE ON room_access
WHEN OLD.role = 'invited'
BEGIN
  UPDATE room_direct_invites SET status = 'revoked', status_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE room = OLD.room AND status = 'pending' AND (target_account_id = OLD.github_id OR EXISTS (
    SELECT 1 FROM account_identities WHERE provider = 'github' AND subject = target_account_id AND account_id = OLD.github_id))
  AND NOT EXISTS (SELECT 1 FROM room_access ra WHERE ra.room = OLD.room AND ra.role = 'invited' AND (
    ra.github_id = target_account_id OR ra.github_id = (SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = target_account_id)));
END;

-- Linking a raw GitHub invite to an account that already joined (or was
-- banned) closes that redundant invitation without claiming acceptance.
CREATE TRIGGER room_direct_invite_linked_existing AFTER INSERT ON account_identities
WHEN NEW.provider = 'github' AND NEW.subject <> NEW.account_id
BEGIN
  UPDATE room_direct_invites SET status = 'revoked', status_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE status = 'pending' AND target_account_id = NEW.subject AND EXISTS (
    SELECT 1 FROM room_access ra WHERE ra.room = room_direct_invites.room AND ra.github_id = NEW.account_id
      AND ra.role IN ('owner', 'member', 'banned'));
END;

ALTER TABLE room_invite_links ADD COLUMN last_failure_at INTEGER;
ALTER TABLE room_invite_links ADD COLUMN last_failure_reason TEXT CHECK (last_failure_reason IN ('wrong_account', 'expired', 'revoked', 'banned', 'room_closed'));
