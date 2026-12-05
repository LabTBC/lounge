CREATE TABLE room_access_roles (
  room TEXT NOT NULL REFERENCES rooms(id),
  github_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'invited', 'banned')),
  grants TEXT,
  mod_rank INTEGER,
  granted_by TEXT,
  github_login TEXT,
  PRIMARY KEY (room, github_id)
);
INSERT INTO room_access_roles (room, github_id, role, grants, mod_rank, granted_by, github_login)
  SELECT room, github_id, role, NULL, CASE WHEN role = 'owner' THEN 0 ELSE NULL END, NULL, github_login FROM room_access;
DROP TABLE room_access;
ALTER TABLE room_access_roles RENAME TO room_access;
CREATE INDEX room_access_github ON room_access(github_id, room);
CREATE INDEX room_access_mods ON room_access(room, mod_rank) WHERE mod_rank IS NOT NULL;

ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
CREATE INDEX tasks_room_active ON tasks(room, archived);

ALTER TABLE room_projects ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
