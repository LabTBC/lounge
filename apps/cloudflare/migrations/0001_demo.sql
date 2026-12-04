CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active');
CREATE TABLE members (
  room TEXT NOT NULL REFERENCES rooms(id),
  actor TEXT NOT NULL,
  PRIMARY KEY (room, actor)
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  room TEXT NOT NULL REFERENCES rooms(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  owner TEXT,
  FOREIGN KEY (room, owner) REFERENCES members(room, actor)
);
CREATE TABLE activity (
  id INTEGER PRIMARY KEY,
  room TEXT NOT NULL REFERENCES rooms(id),
  task TEXT REFERENCES tasks(id),
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX tasks_room ON tasks(room);
CREATE INDEX activity_room ON activity(room, id);
CREATE TRIGGER task_claimed AFTER UPDATE OF owner ON tasks
WHEN old.owner IS NULL AND new.owner IS NOT NULL
BEGIN
  INSERT INTO activity (room, task, actor, kind)
  VALUES (new.room, new.id, new.owner, 'task_claimed');
END;

INSERT INTO rooms (id, name, goal) VALUES ('demo', 'Lounge demo', 'Verify cross-client room and task coordination');
