CREATE TABLE room_projects (
  id TEXT PRIMARY KEY NOT NULL,
  room TEXT NOT NULL REFERENCES rooms(id),
  name TEXT NOT NULL COLLATE NOCASE,
  UNIQUE (room, name)
);

ALTER TABLE tasks ADD COLUMN project_id TEXT REFERENCES room_projects(id);
CREATE INDEX tasks_room_project ON tasks(room, project_id);
