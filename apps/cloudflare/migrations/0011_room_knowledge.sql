CREATE TABLE room_knowledge (
  id TEXT PRIMARY KEY NOT NULL,
  room TEXT NOT NULL REFERENCES rooms(id),
  title TEXT NOT NULL,
  keywords TEXT NOT NULL,
  body TEXT NOT NULL,
  search_text TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX room_knowledge_recent ON room_knowledge(room, updated_at DESC, id);
