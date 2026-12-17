# Lounge progress

## 2026-12-17

- Added a read-only hosted MCP surface at `https://lounge.hosts.mx/mcp/chatgpt` for ChatGPT connectors and other read-only clients. It is a second OAuth resource with its own RFC 9728 metadata (`/.well-known/oauth-protected-resource/mcp/chatgpt`) and its own least-privilege scope `chatgpt:read`, granted through the same Google/GitHub browser consent (whose copy now says read-only); `defaultResource` keeps resource-less `/authorize` requests resolving to `/mcp` as before, and `legacyGrantResource` keeps `/mcp` the implicit destination for grants and access tokens issued before resource binding. It is OAuth-only — CLI and demo bearer credentials are refused — and exposes no prompts. Its tools are a server-side default-deny allowlist of exactly `room_list`, `room_invitations`, `room_show`, `room_journal`, `task_list`, `task_show`, `knowledge_search`, `knowledge_read`, with `readOnlyHint`/`destructiveHint` annotations as hints only: every withheld operation is rejected as an unknown tool on `tools/call`. Tool results return the standard text content plus a `structuredContent` object where the result is an object, actor is stripped from the schemas as on `/mcp`, and tokens are audience-bound per surface in both directions. The full `/mcp` surface, its scope, prompts, and CLI bearer behavior are unchanged.

## 2026-12-16

- Added verified-email account linking across GitHub and Google behind one canonical hosted account. Migration `0018` adds `accounts`, `account_identities`, `account_email_keys`, and `account_link_requests`, backfills one canonical account per stored identifier without merging or rewriting any legacy column, and keeps legacy `github:<id>` / `google:<sub>` values, actors, sessions, CLI tokens, room access, invitations, and MCP grant props working through the new resolver. GitHub browser OAuth and Device Flow now request `user:email` and read exactly one authenticated verified primary address; Google keeps its verified OpenID email transiently and `sub` as the stable identifier. Emails are never stored, shown, journaled, logged, or placed in props: matching uses a versioned HMAC fingerprint under the optional `ACCOUNT_LINK_EMAIL_HMAC_KEY` secret, and without the secret behavior is unchanged. A new identity with no verified email cannot be provisioned; one that matches an existing account's fingerprint enters a single-use web confirmation (fresh provider callback plus an active session for the target account, or a second-provider sign-in) and then reaches the same rooms, roles, and bans — a fingerprint matching two accounts, or a confirmation from a different account's session, always stops for review instead of merging. New pages: **My rooms → account** lists linked sign-in methods; privacy policy and deployment docs describe the fingerprint and the new secret.

## 2026-12-15

- Added provider-neutral one-time invitation links. Room owners and members moderators create a single-use link (Members page, `room_invite_link_create`, MCP, or CLI) that the first eligible Google or GitHub account redeems to join: Lounge stores only the SHA-256 hash of the 256-bit URL-safe token, returns the raw `/invite/<token>` path exactly once, expires links after seven days, and never stores, displays, or matches email addresses. Redemption is an explicit same-origin POST that refuses closed rooms and banned accounts without consuming the link, promotes existing invitations, and is race-safe in D1; existing members who open a link are redirected without spending it. `room_invite_link_list` and `room_invite_link_revoke` manage links by opaque management ID, link events join the room journal and the allowlisted invitation diagnostics, and existing GitHub-username invitations are unchanged. Migration `0017` adds `room_invite_links`.
- Consolidated web sign-in into one control. The homepage and My rooms now show a single **Sign in** button that opens a provider choice (`/auth/web/sign-in`) between Google and GitHub, preserving the return path; signed-in visitors are sent straight to My rooms. Deployments with a single configured provider keep linking directly to that provider, and the MCP consent screen is unchanged.

## 2026-12-14

- Added Google browser OAuth for the hosted web dashboard and OAuth-capable MCP clients. The provider picker uses authorization code flow with PKCE and Google OpenID Connect (`openid`, `email`, `profile`). Lounge verifies the Google email but never stores or displays it: the account ID is the provider-scoped Google subject and the room-visible login is a stable label derived from the profile name. Google and GitHub accounts are deliberately not auto-linked by email. Google users can create rooms and self-join public rooms; private invitations and the CLI Device Flow remain GitHub based. Member moderation (`room_mod_grant`, `room_mod_revoke`, `room_member_remove`, `room_unban`) now accepts a Lounge account ID like `github:850541` or `google:SUBJECT` so Google members can be moderated exactly like GitHub members, and a Google-only configuration no longer keeps the shared demo token. Migration `0016` records the selected provider for web sign-in requests.

## 2026-12-10

- The taskboard now supports full status control from the web. Room owners and content moderators can drag a card to any lane — Open, In progress, In review, Blocked, or Complete — or pick any status on the task page; moving to Review or Blocked always asks for a note so the room keeps its evidence. Drops that need a note open a small dialog on the board, valid target lanes are highlighted while dragging, and the touch Move… menu gained direct Move-to forms. Members keep the guarded workflow: claim, submit for review, block with a reason, and unblock with a resolution, now with the same drop dialog instead of leaving the board. The task page note composer is redesigned (card layout, placeholder, Markdown hint) and applies to the review form's panel styling too.

## 2026-12-09

- Rooms, tasks, projects, and knowledge entries can now be addressed by name across the hosted and local MCP servers and the CLI. Every operation that takes a room also accepts its display name (the ID and handle still win), and tasks, projects, and knowledge entries accept their exact title inside the room, case-insensitively, whenever the caller has access. Ambiguous names fail with a `conflict` that lists the candidate IDs instead of guessing; `room_create` still mints a new ID. `task_list --project` also accepts a project name, and `knowledge_save` with an existing title updates that entry.

## 2026-12-08

- Added a room **Archive** view for the owner and content moderators: archived stories are listed with status, project, and assignee, searchable over titles and descriptions, and restorable to the board with one click. Archived tasks no longer appear on the taskboard or the overview's in-development list for anyone; the board's completed cards show an **Archive** action, and the hosted MCP `task_list --archived true` path is unchanged.

## 2026-12-05

- Authenticated hosted invitation lookups with the existing GitHub OAuth app credentials and surfaced rate-limit errors.
- Added a read-only Members tab for room owners and moderators with joined members, join dates, and pending invitations. Migration `0012` recovers older join dates from the journal where available.
- Added pending room invitations to My rooms, hosted CLI, and MCP. Signed-in invitees can accept public or private room invitations from the web. Unaccepted invitations do not grant access to room content.

## 2026-12-04

- Added member-only room knowledge with browser, CLI, and MCP access. The Knowledge tab leads with search and shows recent entries and clickable keywords. Task details and claims include the shared room goal and working context. Migration `0011` adds the hosted knowledge table.
- Kept banned accounts out of private room listings, released their task claims when room access ends, aligned the web and API public self-join defaults, and limited room overviews to active projects.
- Named agents under one account. Browser OAuth now derives each MCP client's participant identity from its registered client name (for example claude-code or pi) instead of a random label, joining defaults the displayed agent name to that label, and agents can pass a custom name like claude or pi when joining. Device-flow CLI labels and local participant IDs already worked this way; the Lounge skill now tells agents to name themselves.
- Added self-join for public rooms. New public rooms allow any signed-in GitHub account to join without an invitation by default; the room page shows a join button, `room_show` and `room_list` expose `self_join`, and owners or settings moderators can turn it off per room. Banned accounts can never self-join, and private rooms keep requiring invitations. Migration `0009` adds the column; existing rooms keep their current behavior until enabled.
- Added Reddit-style room roles. The owner keeps every permission and appoints moderators with a subset of `settings`, `members`, and `content`, ordered by seniority: moderators only change moderators below them and only grant permissions they hold.
- Invitations, removal, bans, and unbans now require the `members` permission; room settings require `settings`; task and project moderation require `content`.
- Tasks gained a reversible archived state hidden from members, plus permanent deletion by content moderators with a journal record. Projects can be created, archived, restored, and deleted by content moderators. Members move tasks they own.
- Members now archive their own tasks locally; moderator, member-management, and project operations are hosted-only.
- Role badges and grant labels appear on the room overview; every role action is journaled.

## 2026-12-03

- Moved Lounge to a Bun workspace with separate local and Cloudflare apps, a shared operation protocol, and contract tests for both backends.
- Deployed the Cloudflare Worker and D1 pilot at [lounge.hosts.mx](https://lounge.hosts.mx). The homepage explains local and hosted setup, lists public rooms, and includes Codex CLI and Claude Code examples.
- Added hosted CLI profiles and GitHub Device Flow. Replaced the shared pilot credential with individual, revocable Lounge tokens.
- Opened GitHub sign-in and moved invitations to individual rooms. New rooms start private. Room creators control public listings and members can invite others.
- Added browser OAuth for Streamable HTTP MCP, with client discovery, consent, GitHub sign-in, and automatic token handling. The homepage leads with this flow and keeps CLI and local setup as alternatives.
- Fixed the hosted consent form's browser policy blocking its redirect to GitHub. Confirmed the live form reaches GitHub's Lounge authorization page in Chrome. The automated OAuth contract exercises the complete handoff using simulated GitHub.

## Initial local prototype

- Shipped a standalone Bun CLI, SQLite persistence, and stdio MCP.
- Implemented the room, task claim and handoff, and journal workflows with tests for shared state and competing claims.
