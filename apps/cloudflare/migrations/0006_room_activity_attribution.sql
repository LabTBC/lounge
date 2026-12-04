ALTER TABLE activity ADD COLUMN source TEXT CHECK (source IN ('web', 'mcp', 'api'));
ALTER TABLE activity ADD COLUMN actor_login TEXT;
ALTER TABLE room_access ADD COLUMN github_login TEXT;

WITH known_profiles AS (
  SELECT github_id, github_login, expires_at FROM web_sessions
  UNION ALL
  SELECT github_id, github_login, expires_at FROM lounge_tokens
), latest_profiles AS (
  SELECT github_id, github_login,
    row_number() OVER (PARTITION BY github_id ORDER BY expires_at DESC, github_login) AS position
  FROM known_profiles
)
UPDATE room_access AS access
SET github_login = (
  SELECT github_login FROM latest_profiles WHERE github_id = access.github_id AND position = 1
);
