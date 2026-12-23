CREATE TABLE task_tags (
  room TEXT NOT NULL REFERENCES rooms(id),
  task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (room, task, tag)
);
CREATE INDEX task_tags_room_tag ON task_tags(room, tag);
