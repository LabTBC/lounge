-- Cache only the last journaled effective status. Task reads continue to use
-- the shared roll-up model, and no workflow status is overwritten here.
CREATE TABLE container_status_journal (
  task TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  room TEXT NOT NULL REFERENCES rooms(id),
  status TEXT NOT NULL,
  cause_task TEXT,
  cause_note TEXT
);

-- The dispatcher rows live only for the duration of a task mutation. This
-- lets insertion, deletion, reparenting and status changes share one trigger.
CREATE TABLE container_status_change (
  id INTEGER PRIMARY KEY,
  room TEXT NOT NULL,
  cause_task TEXT,
  cause_note TEXT,
  old_parent TEXT,
  new_parent TEXT
);

CREATE TRIGGER container_status_transition AFTER UPDATE OF status ON container_status_journal
WHEN OLD.status <> NEW.status
BEGIN
  INSERT INTO activity (room, task, actor, kind, message, created_at)
  VALUES (NEW.room, NEW.task, 'system', 'task_container_status_changed',
    'Container status changed from ' || OLD.status || ' to ' || NEW.status || ' because task ' || NEW.cause_task || ': ' || NEW.cause_note,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
END;

CREATE TRIGGER container_status_recompute AFTER INSERT ON container_status_change
BEGIN
  -- Starting from the changed container and the old/new parent, follow only
  -- container ancestors. A work parent's own status is independent of its
  -- descendants. The NULL cause is used once to seed existing rooms.
  INSERT INTO container_status_journal (task, room, status, cause_task, cause_note)
  SELECT root, NEW.room,
    CASE
      WHEN max(is_open) = 1 THEN CASE WHEN max(is_terminal - is_open) = 1 OR max(has_reopened_container) = 1 THEN 'in_progress' ELSE 'open' END
      WHEN max(is_started) = 1 THEN 'in_progress'
      WHEN max(is_blocked) = 1 THEN 'blocked'
      WHEN min(is_complete) = 1 THEN 'complete'
      ELSE 'review'
    END,
    NEW.cause_task, NEW.cause_note
  FROM (
    WITH RECURSIVE ancestors(id) AS (
      SELECT id FROM tasks WHERE room = NEW.room AND is_container = 1
        AND (NEW.cause_task IS NULL OR id IN (NEW.cause_task, NEW.old_parent, NEW.new_parent))
      UNION
      SELECT parent.id FROM ancestors a JOIN tasks child ON child.id = a.id
        JOIN tasks parent ON parent.id = child.parent_id AND parent.room = NEW.room AND parent.is_container = 1
    ), walk(root, id, status, is_container, archived, is_terminal) AS (
      SELECT a.id, t.id, t.status, t.is_container, 0,
        NOT EXISTS (SELECT 1 FROM tasks c WHERE c.room = NEW.room AND c.parent_id = t.id)
      FROM ancestors a JOIN tasks t ON t.id = a.id
      UNION
      SELECT w.root, c.id, c.status, c.is_container, c.archived,
        c.archived = 1 OR c.is_container = 0 OR NOT EXISTS (SELECT 1 FROM tasks g WHERE g.room = NEW.room AND g.parent_id = c.id)
      FROM walk w JOIN tasks c ON c.parent_id = w.id AND c.room = NEW.room
      WHERE w.is_container = 1 AND w.archived = 0 AND w.is_terminal = 0
    )
    SELECT root, is_terminal,
      is_terminal AND archived = 0 AND (is_container = 1 OR status = 'open') AS is_open,
      is_terminal AND archived = 0 AND is_container = 0 AND status = 'in_progress' AS is_started,
      is_terminal = 0 AND status IN ('in_progress', 'review', 'complete') AS has_reopened_container,
      is_terminal AND (archived = 1 OR (is_container = 0 AND status = 'blocked')) AS is_blocked,
      archived = 0 AND status = 'complete' AS is_complete
    FROM walk
  )
  WHERE 1
  GROUP BY root
  ON CONFLICT(task) DO UPDATE SET status = excluded.status, cause_task = excluded.cause_task, cause_note = excluded.cause_note
  WHERE container_status_journal.status <> excluded.status;

  DELETE FROM container_status_journal WHERE task = NEW.cause_task
    AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = NEW.cause_task AND is_container = 1);
  DELETE FROM container_status_change WHERE id = NEW.id;
END;

-- Pre-existing manually assigned containers become unowned. Preserve actual
-- review and completion states, and preserve reopened unowned containers.
UPDATE tasks SET status = CASE WHEN status = 'blocked' OR (status = 'in_progress' AND owner IS NOT NULL) THEN 'open' ELSE status END,
  owner = NULL, claimed_at = NULL, last_activity_at = NULL
WHERE is_container = 1 AND (owner IS NOT NULL OR status = 'blocked');

-- Establish a baseline without writing historical transition claims.
INSERT INTO container_status_change (room)
SELECT DISTINCT room FROM tasks WHERE is_container = 1;

-- Existing containers whose stored workflow predates the derived state
-- must wait for a fresh independent review after their children finish.
UPDATE tasks SET status = 'in_progress', owner = NULL
WHERE is_container = 1 AND archived = 0 AND (
  (status = 'complete' AND (SELECT status FROM container_status_journal WHERE task = tasks.id) <> 'complete')
  OR (status = 'review' AND NOT EXISTS (SELECT 1 FROM activity WHERE task = tasks.id AND kind = 'task_review'))
);

CREATE VIEW container_initial_review AS
SELECT t.id, t.room, count(child.id) AS n, group_concat(child.id || ' ' || child.title, ', ') AS children
FROM tasks t JOIN tasks child ON child.parent_id = t.id AND child.room = t.room
LEFT JOIN container_status_journal state ON state.task = child.id
JOIN rooms r ON r.id = t.room AND r.status = 'active'
WHERE t.is_container = 1 AND t.status IN ('open', 'in_progress') AND t.archived = 0
GROUP BY t.id, t.room
HAVING min(child.status = 'complete' AND child.archived = 0 AND (child.is_container = 0 OR state.status = 'complete')) = 1;

INSERT INTO activity (room, task, actor, kind, message, created_at)
SELECT room, id, 'system', 'task_review', 'Summary: All ' || n || ' children complete; validation: child count by status: ' || n || ' complete, 0 open',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM container_initial_review;
INSERT INTO activity (room, task, actor, kind, message, created_at)
SELECT room, id, 'system', 'task_auto_review', 'All ' || n || ' children complete: ' || children,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM container_initial_review;
UPDATE tasks SET status = 'review', owner = NULL WHERE id IN (SELECT id FROM container_initial_review);
DROP VIEW container_initial_review;

CREATE TRIGGER container_status_after_insert AFTER INSERT ON tasks
WHEN NEW.is_container = 1 OR NEW.parent_id IS NOT NULL
BEGIN
  INSERT INTO container_status_change (room, cause_task, cause_note, new_parent)
  VALUES (NEW.room, NEW.id, 'created', NEW.parent_id);
END;

CREATE TRIGGER container_status_after_update AFTER UPDATE OF status, archived, parent_id, is_container ON tasks
WHEN OLD.status <> NEW.status OR OLD.archived <> NEW.archived OR OLD.parent_id IS NOT NEW.parent_id OR OLD.is_container <> NEW.is_container
BEGIN
  INSERT INTO container_status_change (room, cause_task, cause_note, old_parent, new_parent)
  VALUES (NEW.room, NEW.id,
    CASE WHEN OLD.parent_id IS NOT NEW.parent_id THEN 'moved between parents'
      WHEN OLD.archived <> NEW.archived THEN CASE WHEN NEW.archived = 1 THEN 'archived' ELSE 'restored' END
      WHEN OLD.is_container <> NEW.is_container THEN 'container type changed'
      ELSE OLD.status || ' to ' || NEW.status END,
    OLD.parent_id, NEW.parent_id);
END;

CREATE TRIGGER container_status_after_delete AFTER DELETE ON tasks
WHEN OLD.is_container = 1 OR OLD.parent_id IS NOT NULL
BEGIN
  INSERT INTO container_status_change (room, cause_task, cause_note, old_parent)
  VALUES (OLD.room, OLD.id, 'deleted', OLD.parent_id);
END;
