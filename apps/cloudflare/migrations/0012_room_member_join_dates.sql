ALTER TABLE room_access ADD COLUMN joined_at TEXT;

-- Recover dates from account-attributed activity. Keep undated legacy memberships nullable.
UPDATE room_access AS access
SET joined_at = (
  SELECT event.created_at FROM activity AS event
  WHERE event.room = access.room
    AND event.actor GLOB 'github:' || access.github_id || ':*'
    AND event.kind = CASE access.role WHEN 'owner' THEN 'room_created' ELSE 'room_joined' END
    AND event.id > coalesce((
      SELECT MAX(boundary.id) FROM activity AS boundary
      WHERE boundary.room = access.room AND (
        (boundary.kind = 'room_invited' AND boundary.message = 'Invited @' || access.github_login COLLATE NOCASE)
        OR (boundary.kind = 'room_member_removed' AND boundary.message = 'Removed @' || access.github_login COLLATE NOCASE)
        OR (boundary.kind = 'room_member_unbanned' AND boundary.message = 'Unbanned @' || access.github_login COLLATE NOCASE)
      )
    ), 0)
  ORDER BY event.id LIMIT 1
)
WHERE access.role IN ('owner', 'member');
