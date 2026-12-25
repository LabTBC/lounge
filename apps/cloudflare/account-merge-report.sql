-- Read-only aggregate checks. No account identifiers, email keys or credentials.
SELECT count(*) AS merged_users,
  count(CASE WHEN json_extract(preview,'$.sourceUsername') IS NOT NULL
    AND json_extract(preview,'$.targetUsername') IS NOT NULL THEN 1 END) AS dual_username_merges
FROM account_merges;

SELECT count(*) AS inconsistent_merges FROM account_merges m
WHERE EXISTS (SELECT 1 FROM room_access WHERE github_id = m.source_id)
   OR EXISTS (SELECT 1 FROM account_email_keys WHERE account_id = m.source_id)
   OR EXISTS (SELECT 1 FROM account_identities WHERE account_id = m.source_id)
   OR EXISTS (SELECT 1 FROM accounts WHERE id = m.source_id AND username IS NOT NULL)
   OR (SELECT count(DISTINCT provider) FROM account_identities WHERE account_id = m.target_id) <> 2
   OR EXISTS (SELECT 1 FROM tasks WHERE substr(owner,1,length(m.source_prefix)+1) = m.source_prefix || ':');

SELECT count(*) AS pending_requests,
  count(CASE WHEN json_extract(p.preview,'$.conflicts') > 0 THEN 1 END) AS blocked_requests
FROM account_merge_previews p JOIN account_link_requests r ON r.id = p.request_id
WHERE r.consumed_at IS NULL AND r.expires_at > unixepoch();

SELECT count(*) AS username_collisions FROM (
  SELECT username FROM accounts WHERE username IS NOT NULL
  GROUP BY username HAVING count(*) > 1
);
