-- Nested tickets (design docs/nested-tickets.md, task 27).
-- 0013 is taken by the unmerged mandatory-brief PR, so this uses 0014;
-- migration order is by filename, and a gap in numbering is harmless.
ALTER TABLE tasks ADD COLUMN parent_id TEXT REFERENCES tasks(id);
ALTER TABLE tasks ADD COLUMN is_container INTEGER NOT NULL DEFAULT 0;
CREATE INDEX tasks_room_parent ON tasks(room, parent_id);
CREATE INDEX tasks_parent ON tasks(parent_id);
