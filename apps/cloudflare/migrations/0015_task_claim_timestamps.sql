ALTER TABLE tasks ADD COLUMN claimed_at TEXT;
ALTER TABLE tasks ADD COLUMN last_activity_at TEXT;
UPDATE tasks SET claimed_at = (SELECT created_at FROM activity WHERE activity.task = tasks.id AND activity.kind = 'task_claimed' ORDER BY activity.id DESC LIMIT 1),
  last_activity_at = (SELECT created_at FROM activity WHERE activity.task = tasks.id AND activity.kind = 'task_claimed' ORDER BY activity.id DESC LIMIT 1)
  WHERE owner IS NOT NULL AND claimed_at IS NULL;
