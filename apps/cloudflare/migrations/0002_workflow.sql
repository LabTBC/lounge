ALTER TABLE rooms ADD COLUMN context TEXT NOT NULL DEFAULT '';
ALTER TABLE members ADD COLUMN name TEXT NOT NULL DEFAULT '';
UPDATE members SET name = actor WHERE name = '';
CREATE INDEX activity_task ON activity(task, id);
