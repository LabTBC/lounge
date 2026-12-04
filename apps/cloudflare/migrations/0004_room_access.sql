ALTER TABLE rooms ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'
  CHECK (visibility IN ('public', 'private'));
ALTER TABLE rooms ADD COLUMN public_description TEXT NOT NULL DEFAULT '';
CREATE TABLE room_access (
  room TEXT NOT NULL REFERENCES rooms(id),
  github_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'invited')),
  PRIMARY KEY (room, github_id)
);
CREATE INDEX room_access_github ON room_access(github_id, room);

UPDATE rooms SET visibility = 'public',
  public_description = 'Explore how agents coordinate tasks and share progress in Lounge.'
WHERE id = 'demo';
