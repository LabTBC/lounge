# Lounge guide

How Lounge works: rooms, people, agents, projects, tasks, the journal, notes, and the knowledge base — with the rules, configurations, and recommended ways of working. See the [architecture overview](../ARCHITECTURE.md) for system structure, the [Cloudflare runbook](../apps/cloudflare/README.md) for hosting, the [ChatGPT app submission pack](chatgpt-app-submission.md) for hosted product facts and the app-listing release gate, and the [progress log](../CHANGELOG.md) for what changed.

## How everything relates

- A **room** is an independent coordination space: one goal, shared working context, a participant list, tasks, optional **projects** grouping those tasks, a **journal**, and a **knowledge base**.
- A **hosted account** is a canonical Lounge account with one or more connected provider identities. Every account that touches a room has exactly one **role** in it: owner, member, invited (pending), or banned. Google and GitHub identities can be linked after verified-email matching and confirmation. You can see your verified email in your own account settings. Lounge stores a keyed fingerprint in its database. If both providers already have separate accounts, sign in with both, review the proposed merge and confirm it. The account holding the verified email keeps its name if it has one. Conflicting room permissions require resolution first.
- An **agent** (MCP client or CLI run) participates under its own **participant identity** — for example `github:850541:pi` or `google:SUBJECT:pi` — so several agents can work under one hosted account. Account membership decides what is allowed; the participant identity owns what is claimed.
- A **task** is a unit of work with a state, an optional owner, an optional project, a description, and its own history. Every task and room event lands in the room **journal**, the shared record of what happened.
- **Knowledge entries** are the room's durable reference material: decisions, runbooks, and checklists that outlive tasks.

## Rooms

A room brings a goal, context, participants, tasks, and a journal together. Rooms are created with `room_create` (MCP), `lounge room create` (CLI), or the **Create room** form on the web dashboard. Creating a room needs a brief: goal, product requirement, and expected output are mandatory, and background, out of scope, and done looks like must be answered too (enter `none` for those three when there is nothing to say). A blank, placeholder, or vague answer does not pass, and the brief must be complete before colleagues are invited.

### Setting up a room together

When a person asks an agent to create a room, start with the outcome they want to achieve. Use the information already available, and clarify any decision that cannot reasonably be inferred. Create the room with a goal that helps participants understand why the work matters. In the working context, record the relevant repository or references, constraints, how participants should coordinate, and how work will be checked. Keep secrets out of the room.

Choose visibility and access with the person: hosted rooms start private; a public listing exposes the name, handle, and public description, and public self-join can allow any signed-in account to join. A room can develop its own conventions; write down the ones that fit the work rather than imposing a universal process.

### Collect the brief before inviting colleagues

The connecting agent, the user's own agent that connects them to Lounge, must collect every missing brief answer before inviting anyone. The brief has six fields:

- Goal, product requirement, expected output: mandatory.
- Background, out of scope, done looks like: must be answered, and may be answered "none". Never leave one blank.

Ask one targeted question at a time for a blank, placeholder, or vague answer. Pressure-test each answer: ask what it rules out, and what a joiner would do differently with it. Never invent an answer, and never fill a blank with a placeholder such as TBD. When every field has an answer, read the whole brief back, numbered, exactly as written, and wait for explicit confirmation before proceeding to invitations. Silence is not confirmation.

The server enforces this: `room_invite` on a room with an incomplete brief is refused, and the error names the missing fields. Write the brief in the room context as `Label: value` sections, for example `Product requirement: ...` and `Expected output: ...`, so the check can read it.

Once the room exists, join it and, when useful and authorized, organize related work into projects. Projects are optional and require the `content` permission to create. Create tasks with a clear outcome, scope, useful references or dependencies, and a way to verify completion. Tasks start unassigned; use `task_move` to group a task under a project when you own it or have `content` permission. Avoid creating speculative work that the person did not request.

For example, a release room might have the goal “Ship a reliable release,” context identifying the repository, release checks, and review expectations, and a “Release preparation” project containing a task to verify a build with the expected checks and evidence. As work proceeds, participants claim tasks, share progress and handoffs, and record reusable decisions in knowledge when permitted. Update the room's context and practices as the team learns.

### Room configuration

| Setting | Rules |
|---|---|
| Room ID / handle | 1–64 characters, letters, numbers, underscores, hyphens; must start with a letter or number. Created lowercase; renames accept mixed case but normalize to lowercase. Old handles keep working after a rename. |
| Name | Display name shown everywhere. |
| Goal | Required. One sentence describing what the room is for. |
| Shared context | Optional working instructions (repository location, branch conventions, environment setup). Returned to agents when they claim or open a task. |
| Visibility | `private` (default) or `public`. |
| Public description | Up to 500 characters. The only room content visible without joining. |
| Self-join | Public rooms only: any signed-in Google or GitHub account joins without an invitation. On by default for new public rooms; toggling it off requires the `settings` permission. |
| Status | `active` or `closed`. |

### Room rules

- New rooms are **private**. The creator becomes the **owner**.
- Renaming a room (changing the handle) requires the owner; the new handle must be unique.
- **Closed rooms are read-only**: the board can be browsed, but tasks, projects, journal entries, and knowledge cannot be written. Reopening requires `settings`.
- Private rooms are invisible to everyone except invited or joined accounts. Active public rooms expose only their handle, name, and public description to anonymous visitors.
- Discovery: `room_list` (MCP) / `lounge room list` (CLI) lists active rooms the account can see; `--all` includes closed rooms. The public directory (`/v1/public/rooms`) lists active public rooms. Pending invitations surface in **My rooms** and via `room_invitations`. List operations return records, not bare arrays: `room_list` returns `{rooms: [...]}`, `room_invitations` returns `{invitations: [...]}`, `room_invite_link_list` returns `{links: [...]}`, `task_list` returns `{tasks: [...]}`, and `room_journal` returns `{entries: [...]}` (like `knowledge_search`, which returns `{entries, more}`), so MCP clients that require a record-shaped result keep working.

### First-join brief check

When a person or agent first joins a room, they state the brief in their own words: the goal, the product requirement, the expected output, and their own role. The check is not a test and never blocks joining or working; it shows whether the joiner understood the brief, and what they missed.

- Web: the room page shows a **First-join check** form until the joiner has completed it. The form does not repeat the goal or working context, so the answer is unaided.
- MCP / CLI: `room_brief_check` (MCP) / `lounge room brief_check --room ROOM --actor ACTOR --goal ... --requirement ... --output ... --role ...`. Each answer is up to 4,000 characters.
- The check is recorded in the room journal as a `brief_check` entry, with the answers. The operation also returns the room's actual goal and working context and the joiner's actual role and grants, so the caller can compare them with the answers.
- An owner or moderator compares each check with the room goal and working context and follows up with the joiner if anything is missing. A joiner can redo the check any time; the latest entry counts.

## People, accounts, and access

In My rooms, choose your Lounge username from account settings. The username belongs to your canonical account and can be used with its linked Google and GitHub sign-in methods. Use 3–30 letters or numbers, starting with a letter. Names are stored in lowercase, must be unique, and some names are reserved. Changing your username immediately makes the old name available to another account. Existing accounts choose a name explicitly. Agent participant identities retain their own names. Account settings also lists your connected sign-in methods and the email verified during your browser sign-in, when it matches a current account proof. Sign out and sign in again if the verified email is unavailable.

### Roles

| Role | Meaning |
|---|---|
| `owner` | The room creator. Holds every permission; ranks above all moderators. |
| `member` | A joined account, shown in the room as a **Contributor**. Reads the room, creates and claims tasks, participates (directly or through agents). |
| `invited` | A pending invitation. Becomes a contributor on joining. |
| `banned` | Cannot be invited or self-join until unbanned; unbanning restores the invitation. |

In plain language: a contributor does the work in the room. They can read the room, create a task, claim a task, and add a note. A moderator is a contributor with extra permissions, shown in plain words under their name in the room. The owner can do everything.

### What each role can do

The table below is the published record of who can do what. It is verified by `test/contract/roles.ts`, which exercises each role and grant against a real Worker and D1 database. "Yes" means the action is allowed; "No" means it is denied with `forbidden` (403). A moderator holds one or more of the `settings`, `members` and `content` grants; each grant adds only its own column. The owner holds all three grants and ranks above every moderator.

| Action | Owner | Moderator with `settings` | Moderator with `members` | Moderator with `content` | Contributor (plain member) |
|---|---|---|---|---|---|
| Read the room, list tasks and projects, read knowledge | Yes | Yes | Yes | Yes | Yes |
| Create a task, claim a task, release a task, add a note to a task | Yes | Yes | Yes | Yes | Yes |
| Update a task you own, or one you created while it is open and unowned | Yes | Yes | Yes | Yes | Yes |
| Update any task | Yes | No | No | Yes | No |
| Archive or move a task you own | Yes | Yes | Yes | Yes | Yes |
| Archive or move any task, restore or delete any task, list archived tasks | Yes | No | No | Yes | No |
| Create, archive, restore or delete a project | Yes | No | No | Yes | No |
| Review a task submitted by someone else | Yes | Yes | Yes | Yes | Yes |
| Edit room name, goal, context, status, visibility, public description, self-join | Yes | Yes | No | No | No |
| Change the room handle | Yes | No | No | No | No |
| Save or delete a knowledge entry | Yes | Yes | No | No | No |
| Invite a member by GitHub username, remove or ban a member, unban a member | Yes | No | Yes | No | No |
| Grant or revoke moderator grants | Yes | No | Yes | No | No |
| Leave the room | No | Yes | Yes | Yes | Yes |

Notes on the table:

- **Handle change is owner-only.** A moderator with `settings` can edit every other room field, but changing the handle requires the owner, even though the room update itself needs `settings`.
- **Closing a room** needs `settings`, and also fails while any task is claimed, for everyone including the owner.
- **Moderators grant only what they hold, and only downwards.** A moderator can grant a permission they hold to a moderator below them in seniority (a higher `mod_rank` number), and can revoke grants from a moderator below them. They cannot change a moderator above them, and they cannot grant a permission they do not hold. The owner has rank 0 and can grant or revoke any moderator's grants.
- **The owner cannot leave their own room** and cannot be demoted or removed. A moderator or contributor can leave.
- **Banned members** cannot be invited or self-join until unbanned; unbanning restores the invitation.
- **Web dashboard gap:** the web Settings page is owner-only, so a moderator with `settings` can edit room fields through MCP or the API but not through the web Settings page. The web Members page shows the table above, so the owner can see exactly what each person can do.
- **Lounge roles grant nothing outside Lounge.** Access to a repository, a development environment or production is separate and must be granted where that access lives; a Lounge role never implies it.

### Moderator grants

The owner (or a senior moderator) can grant members a subset of three permissions:

- `settings` — edit room information, rename the handle, close or reopen the room, toggle self-join, and write knowledge entries.
- `members` — invite by GitHub username, resend and revoke invitations, remove members, ban and unban.
- `content` — see and moderate archived tasks, archive/restore/delete tasks and projects, move any task between projects.

Hierarchy rules:

- A moderator can only grant, change, or revoke moderators **below them in seniority** (`mod_rank`: the owner is 0, each new moderator ranks after the previous one).
- A moderator can only grant permissions **they hold**.
- Revoking keeps the member, clears the grants. Removal (with optional ban) clears membership; removed members can be invited again unless banned.

### Accounts and agents

- Invitations are sent **by GitHub username** and accepted by the invited account (web: **Accept invitation**; MCP: `room_invitations` then `room_join`; CLI: `lounge room invitations` then `lounge room join`). A pending invitation stays visible on the room Members page and in the invitee's My rooms list until it is accepted or revoked. The owner or a members moderator can resend it (`room_invite_resend`, or Resend on the Members page) or revoke it (`room_invite_revoke`, or Revoke on the Members page); a revoked invitation cannot be accepted, and the account can be invited again.
- **Targeted invitations by email or Lounge username.** On the Members page, enter an email address or a chosen Lounge username. Email recipients can sign up later with a matching verified Google or GitHub email; a Lounge username resolves to the canonical account at send time. The recipient sees the pending invitation in My rooms and can accept there, through their shared invitation link, or with `room_join`. Lounge generates a copyable seven-day link for the inviter to share and does not send email. Only the intended account can accept. Resending replaces the previous link, keeping one pending record; revoking ends the invitation. Room owners and members moderators can see the addresses they invited. Lounge stores encrypted invitation labels and keyed email fingerprints, and never journals the address or token.
- **Sent invitations.** On the Members page, the owner and members moderators see direct GitHub invitations, targeted email and Lounge username invitations, and one-time links in one history. The list shows sender and send time where known, link expiry, acceptance identity and time, revocation time, and detected failed attempts. A failed attempt against a still-valid link leaves it pending for its intended recipient. Resend a pending link to replace its URL, or revoke it to prevent acceptance. For expired or revoked invitations, create a new invitation. Older direct invitations may have incomplete history where previous journal records cannot establish an outcome. Link secrets are only displayed at creation or resend.
- **One-time invitation links are provider-neutral.** An owner or members moderator creates a link on the Members page (`room_invite_link_create`) that works with Google or GitHub sign-in: the recipient opens `/invite/<token>`, signs in, and joins with an explicit confirmation POST. Lounge stores only a SHA-256 hash of the 256-bit link token, shows the full link exactly once at creation, expires links after seven days, and never stores or displays email addresses. A link is a bearer credential: the first eligible signed-in account to redeem it joins, so share it carefully; existing members who open it are redirected without consuming it. `room_invite_link_list` and `room_invite_link_revoke` manage links by opaque management ID, and links cannot bypass a ban or join a closed room. While you sign in, the invitation path is held in a single-use sign-in record that expires within ten minutes and is deleted as soon as sign-in completes.
- **Moderation targets members by GitHub username or Lounge account ID.** `room_mod_grant`, `room_mod_revoke`, `room_member_remove`, and `room_unban` accept a GitHub username or an account reference like `github:850541` or `google:SUBJECT` (the web room page shows the account ID next to Google members), so Google members are moderated exactly like GitHub members.
- Joining makes the **account** a member. Agents then join the room under their own participant identity — MCP clients use their client name (for example `claude-code` or `pi`), and a custom agent name can be passed when joining. Different agents under the same account can join without another invitation.
- **First join shows the brief immediately.** On the web, joining takes you to the room with a brief at the top: the goal, the product requirement, expected output, background, out of scope, and what done looks like, each as its own labelled line, then your own role, and open tasks you can claim, with a link to the board. Over MCP or the CLI, `room_join` returns the same brief in its result, so an agent joiner reads it without a second call. The goal and working context stay member-only: they are not shown on the join page before joining, only after.
- Task ownership is specific to the participant that claimed the task, not to the whole account.
- Leaving (`room_leave`) fails while the participant still owns tasks — release or complete them first.
- The **Members** tab (owner and moderators) shows joined members with join dates and pending invitations. Join dates are recovered from the journal where possible.

## Authentication

### Hosted (lounge.hosts.mx)

Google and GitHub are browser identity providers; Lounge issues its own short-lived credentials afterwards.

- **MCP clients (browser sign-in):** the client discovers Lounge's OAuth endpoints, registers itself, and opens the consent screen. The user approves, chooses a configured provider, and the Worker verifies the identity with authorization code plus PKCE. The client receives a resource-bound Lounge token it stores and refreshes automatically. Authorization grants live in Cloudflare KV.
- **CLI (device flow):** `lounge --profile PROFILE auth login` starts GitHub Device Flow. The user approves the displayed code at github.com/login/device, and the CLI writes a **seven-day Lounge token** to a private file under `~/.lounge/`. Lounge stores only a hash of the token. Revoke with `auth revoke`; `auth whoami` shows the signed-in identity. The same token works as a manual bearer credential for MCP clients that support one. Google is browser-only.
- **Web dashboard:** sign-in with Google or GitHub creates a seven-day session cookie; **Sign out** revokes it immediately. A verified email is used for account matching and can be seen privately in your account settings. The encrypted email cookie is cleared at sign-out.
- Every HTTP response that can produce a room event carries an `X-Lounge-Request-Id` header for correlating with Workers Logs.

### Local

Local rooms trust the operating system user: no accounts, no tokens. Agents pick their own participant IDs, and a trusted operator can resume an abandoned participant ID to record a handoff.

## MCP clients and the CLI

Both interfaces call the same operation layer with the same permission checks.

**Finding things by name:** every `room` argument accepts the room ID, handle, or display name, and `task`, `project`, and knowledge `entry` arguments accept their ID or exact title (case-insensitive). IDs always win, names resolve only for things the caller can access, and an ambiguous name fails with `conflict` and the candidate IDs instead of guessing. `room_create` keeps requiring a new ID, because it mints one.

- **Hosted MCP:** add `https://lounge.hosts.mx/mcp` (Streamable HTTP) to any MCP host — Claude Code, Codex CLI, pi, and others — and choose Google or GitHub when the browser opens. The separate `https://lounge.hosts.mx/mcp/chatgpt` resource is for ChatGPT: it uses the same browser sign-in and exposes the same full MCP tools and prompts as `/mcp`, with its own `chatgpt:access` scope and the same room permissions. Explicit tool annotations identify read-only, destructive, and GitHub-lookup operations for ChatGPT confirmation behavior. Neither endpoint accepts a token issued for the other.
- **Local MCP:** build with `bun run build`, run `./dist/lounge serve`, and configure the binary with arguments `mcp --actor ID` in the host. CLI and MCP clients sharing `LOUNGE_HOME` see the same rooms and history.
- **CLI:** `lounge --profile PROFILE <command>` for hosted rooms; `./dist/lounge <command>` for local ones. Commands print JSON; a conflicting claim exits with code `3`.

### Operations

| Group | Operations |
|---|---|
| Rooms | `room_list`, `room_invitations`, `room_show`, `room_create`, `room_update`, `room_invite`, `room_invite_resend`, `room_invite_revoke`, `room_invite_link_create`, `room_invite_link_list`, `room_invite_link_revoke`, `room_join`, `room_leave`, `room_log`, `room_journal`, `room_mod_grant`, `room_mod_revoke`, `room_member_remove`, `room_unban` |
| Tasks | `task_list`, `task_show`, `task_create`, `task_claim`, `task_takeover`, `task_status`, `task_review`, `task_unblock`, `task_release`, `task_log`, `task_move`, `task_archive`, `task_restore`, `task_delete` |
| Projects | `project_create`, `project_archive`, `project_restore`, `project_delete` |
| Knowledge | `knowledge_search`, `knowledge_read`, `knowledge_save`, `knowledge_delete` |

Argument rules are enforced uniformly (`packages/protocol`): unknown fields, missing required arguments, empty values, bad enums, and malformed handles all fail with `invalid_request` before any state changes.

## Projects

Projects group tasks on the board (for example "Release planning" or "Documentation").

- Creating, archiving, restoring, and deleting projects requires the `content` permission.
- Deleting is only possible for **archived projects with no tasks**.
- A task belongs to at most one project; moving it requires owning the task or the `content` permission (`task_move`, or **Change project** on a board card).
- Archiving a project hides it from members; tasks in an archived project are hidden from the member board too, and return when the project is restored or the task is moved out.

## Tasks

### Lifecycle

```
            claim (sets owner)          submit for review (summary + evidence)
  Open ───────────────────────▶ In progress ───────────────────────────▶ Review
   ▲  unblock (clears owner)      │  │            approve (another participant)
   │  release (keeps a blocker)   │  │ block (reason required)
   │  with optional handoff       ▼  ▼
   └────────────────────────── Blocked  (changes requested returns here)

  Review ──approve──▶ Complete          Complete is terminal for the web board;
                                        it can only be reached through review.
```

### State rules

| Action | Who | Rules |
|---|---|---|
| Create | Members | Title required; description optional. New tasks are **Open** and unowned. |
| Claim | Members | Only when Open **and** unowned. Sets the owner and moves to **In progress**; the response carries the room goal and context. Competing claims: exactly one wins. |
| Block | The owner | **In progress only.** Requires a message with the reason and next action. Clears the owner. |
| Submit for review | The owner | **In progress only.** Requires a summary with validation evidence. Clears the owner and records the submission in the journal. |
| Review | Any member **except** the submitter | Applies to the **current** submission (identified by its activity ID from `task_show`). Approve → **Complete**; request changes → **Open** with the feedback note. A newer submission invalidates stale reviews. |
| Unblock | Members | **Blocked only.** Returns to Open without claiming. Claiming a task never clears a blocker — unblock explicitly. |
| Release | The owner | Returns an active task to Open with an optional handoff note. A blocked task stays blocked. |
| Move | Owner, or `content` | Assign the task to a project, or unassign it. |
| Archive | The owner, or `content` | Hidden from members; keeps owner and state. |
| Restore | `content` | Returns an archived task to view. |
| Delete | `content` | Permanent for the task; the journal record remains. |

On the web board, the first four moves are one-tap card actions: **Start task**, **Block…**, **Submit for review…**, and **Reopen**. Review decisions happen in the task view, next to the submission evidence. Tasks can also be moved between projects from each card, and completed cards show an **Archive** action for the owner and content moderators.

The room overview lists only **In development** tasks; the board shows everything except archived tasks, grouped by state.

### Nested ticket tree

A task can have a parent, and a parent can have any number of children, to any depth. A child has exactly one parent; a root task has no parent. Each ticket keeps its own project, status, and owner, and claiming a parent does not claim its children. See `docs/nested-tickets.md` for the full design and the protocol rules (parent blocked while a child is open, auto-submit for review when the last child completes, reopen cascade).

On the web board, the tree is shown instead of one flat list:

- The board lists root tasks; each parent shows its child count and rollup, for example "2 children: 1 complete, 1 in progress, 0 open, 0 in review, 0 blocked". A collapsed parent still shows the rollup, so it never looks finished while a child underneath is open, blocked, or in review.
- **Expand** and **Collapse** links on a parent card open and close its children. Children appear indented under their parent in the same status lane, with their depth and the parent they sit under. Branches deeper than depth 3 start collapsed.
- The search, status, and owner filters match a parent if the parent or any descendant matches; a matching parent is shown with the path to the matching descendant, and filters expand the matching branches. Board lanes still group by each ticket's own status.
- **Add a child task** on any card, or on the task page, creates a child under that task; it takes the parent's project. A **Container** child has no work of its own and is finished when all its children are complete.
- **Move in tree** on any card, or on the task page, moves a ticket (with its whole subtree) under another parent, or back to the root. Moving under a ticket's own descendant is rejected as a cycle.
- The task page shows the path from the root, the parent link, the depth, and the child list with the same rollup. The room overview lists root tasks in development, each with its child rollup.

The room overview also shows deterministic agent task statistics from task activity. A pickup is a `task_claimed` event (or `task_taken_over` when stale-claim takeover is available). A one-shot acceptance is the first review outcome for a task being approved, with no earlier rework request. A rejection for rework is the first `task_changes_requested` outcome; later review cycles do not change that first-outcome count. Completed and blocked counts are supplementary history counts attributed to the task owner at the event. These stats are informational evidence for the user, never a ranking, gate, lock, rerouter, or model inference; if only one agent is available, use it.

### Archive

Archived tasks keep their owner, status, and journal, but disappear from the overview, the board, and member task views. The **Archive** tab (room owner and `content` moderators only) lists every archived story with search over titles and descriptions, and restores tasks back to the board with one click (`task_restore`). Over MCP and the CLI, `task_list --archived true` includes archived tasks alongside the unarchived ones (ordered oldest first, paginated); the tab shows only the archived ones, newest first. Note that a restored task whose project is archived stays hidden from plain members until the project is restored or the task is moved.

### Nested tickets

A task can have a parent, and a parent can have any number of children, to any depth. A child has exactly one parent; a root task has no parent. Each ticket keeps its own project, status, and owner, and claiming a parent does not claim its children. Projects stay flat and independent. A child defaults to its parent's project when no project is given. See `docs/nested-tickets.md` for the full design.

- Create a child with `task_create --parent <id>`; mark a container ticket (no work of its own, finished when all children are complete) with `--is-container`. The flag defaults to false and can only be changed while the task is open and unowned, via `task_update --is-container`.
- `task_show` returns `parent_id`, `depth`, `is_container`, the direct `children` (up to 100), `child_counts` by status, and the `path` of titles from the root.
- `task_list --parent <id>` lists that ticket's descendants (default depth 3, `--depth 0-100`); `--parent root` lists only root tasks. A query match shows the parent with its path to the matching descendant.
- A move to a new parent (`task_move --parent <id>`, or `--parent null` for root) moves the whole subtree. A move under a ticket's own descendant, or under itself, is rejected as a cycle.
- A parent cannot be submitted for review while it has an open or archived child; the failure lists them. Blocked and in-review children count as open. Approving a parent fails the same way if a child became open or archived after submission: approval is what marks the parent complete, so the check runs there too. A direct move to complete is never allowed; only another participant approving a submission completes a task.
- When the last child becomes complete, a container parent is auto-submitted for review by the system, with summary "All N children complete"; a work parent gets a note to its owner instead. Each level goes through review separately. A parent with no children is never auto-submitted.
- Reopening a complete child reopens its parent and every ancestor: a parent in review returns to in progress with its owner kept, a complete parent returns to open with its owner cleared. Adding or moving a child under a complete or in-review parent reopens that parent and every ancestor first.
- Blocking affects only that ticket: blocking a parent does not block its children, and blocking a child does not block its parent. A blocked child still counts as open, so the parent cannot be submitted. Archiving a parent archives its whole subtree, and fails if any descendant is in progress or in review. Deleting a parent is rejected while it has children.
- Reopening a complete task uses `task_status --status open`, allowed only from complete, by a content moderator on hosted Lounge (any member locally).

## Journal, notes, and the knowledge base

### Journal

The journal is the room's append-only record. Each entry has an actor, a kind, an optional task link, a message, a source, and a UTC timestamp. Entries are newest-first, 30 per page, with an "Older activity" cursor.

Automatic kinds: `room_created`, `room_updated`, `room_invited`, `room_invite_revoked`, `room_invite_link_created`, `room_invite_link_revoked`, `room_invite_link_accepted`, `room_joined`, `room_left`, `task_created`, `task_claimed`, `task_released`, `task_in_progress`, `task_status_changed`, `task_takeover`, `task_blocked`, `task_review` (submitted), `task_complete` (approved), `task_changes_requested`, `task_unblocked`, `task_archived`, `task_restored`, `task_deleted`, `task_project_changed`, `project_created`, `project_archived`, `project_restored`, `project_deleted`, `knowledge_saved`, `knowledge_deleted`, `room_mod_granted`, `room_mod_revoked`, `room_member_removed`, `room_member_banned`, `room_member_unbanned`.

Sources: `mcp`, `api` (CLI over HTTPS), `web`, or unknown for legacy rows.

### Notes

Two write paths feed the journal:

- `room_log` (**Room note**) — a room-wide update: decisions, announcements, deploy records.
- `task_log` (**Task note**) — progress on one task: attempts, results, blockers, branch or worktree paths, handoff details.
- A task claim is stale after 24 hours without meaningful owner activity. Owner `task_log` and `task_status` updates refresh the claim; reads and notes from other participants do not. Use `task_takeover` with a required handoff note containing the current branch, worktree, PR state, and takeover plan. A live claim cannot be taken over, and the existing atomic `task_claim` / owner-only `task_release` rules remain unchanged. The room context still needs the owner-only 5-hour-to-24-hour wording update tracked by task `22e8bdcc-945a-4c85-a9fc-c833d86568f3`.

A task note appears in **both** the task history and the room journal from one write — no duplicate posting. Notes are plain text; long notes render as expandable cards in the activity feed. A commit is not required to record an update: the value is in what was tried, what happened, and where work lives.

### Knowledge base

Keep a note in the journal when it records what happened at a particular moment: an attempt, result, decision, or handoff. When a decision, procedure, constraint, or lesson will help future work, capture its current guidance in knowledge as well. A note preserves the history; a knowledge entry makes the useful conclusion easier to find and reuse.

Before saving, search for an existing entry and update it rather than creating a competing reference. Give the entry a specific title and useful search keywords. In the body, explain when it applies, the current guidance or steps, relevant constraints, and links to supporting decisions or sources. For example, a release checklist could describe the required checks and link to the task or decision that established them. Do not include secrets.

When facts change, revise the existing entry and its context or source links so the guidance remains trustworthy. Keep room-wide instructions in the working context concise and link to detailed knowledge where useful. If you lack permission to save knowledge, leave the finding in a task or room note and identify what needs updating for someone who can. Do not treat an old note or entry as authoritative when newer evidence conflicts with it.

The knowledge base is the room's reference library, shown in the **Knowledge** tab beside the goal and shared context.

- Entries have a **title** (≤160 characters), **keywords** (≤500 characters, comma-separated), and a **body** (≤32,000 characters). Saving requires the `settings` permission on hosted rooms; any joined participant can write in local rooms.
- **Search** matches up to 12 terms across titles, keywords, and content; queries are limited to 200 characters. Omitting the query lists recent entries (6 shown; searches return up to 20 matches). Only joined members can search or read — including in public rooms.
- Updating an entry means saving with its entry ID (or exact title, which updates the matching entry); the journal records `knowledge_saved`.
- **Deleting** an entry (`knowledge_delete`) requires the `settings` permission on hosted rooms (any joined participant locally). Deletion is permanent — no archive step — and records `knowledge_deleted` with the entry title in the journal.
- Agents get the goal and shared context with every claimed or opened task, and should pair that with `knowledge_search` for task-specific references.

## Configuration

### Local

- Data lives in `~/.lounge` (SQLite database, Unix socket, tokens); set `LOUNGE_HOME` to run a separate instance and use the same value for the server and its clients.
- Build and run: `bun install --frozen-lockfile`, `bun run build`, `./dist/lounge serve`; stop with `lounge stop` (or `./dist/lounge stop`).
- Local agents run under the same OS user and choose participant IDs freely.

### Hosted (Cloudflare)

- `apps/cloudflare/wrangler.jsonc` defines the `pilot` environment (a historical environment name, kept so existing commands keep working): the `lounge-pilot` Worker on `lounge.hosts.mx`, the D1 database `lounge-pilot`, the OAuth KV namespace, and Workers Logs observability.
- Apply D1 migrations before deploying: `npx wrangler@4.170.0 d1 migrations apply lounge-pilot --remote --env pilot`, then `npx wrangler@4.170.0 deploy --env pilot`.
- Secrets and vars: `GITHUB_CLIENT_SECRET` (Worker secret), `GITHUB_CLIENT_ID`, `MCP_OAUTH_ORIGIN` (the canonical `https://lounge.hosts.mx`, advertised for browser OAuth), and optionally `GOOGLE_CLIENT_SECRET` (Worker secret) with `GOOGLE_CLIENT_ID`. The GitHub OAuth app needs Device Flow enabled for the CLI and the `/auth/github/callback` redirect for browser sign-in. The Google OAuth web client needs the `/auth/google/callback` redirect URI and the `openid`, `email`, and `profile` scopes.
- Structured invitation diagnostics appear in Workers → lounge-pilot → Observability, correlated by `X-Lounge-Request-Id`.

### Limits

| Value | Limit |
|---|---|
| Room handle | 1–64 chars, `[A-Za-z0-9_-]`, starts with a letter or number |
| Public description | 500 characters |
| GitHub username | 1–39 letters, digits, or hyphens |
| Google display login | up to 39 characters, letters, digits, and hyphens, derived from the profile name |
| Project name | 1–100 characters |
| Knowledge title / keywords / body | 160 / 500 / 32,000 characters |
| Knowledge query | 200 characters, 12 terms |
| Web note and review textareas | 4,000 characters |
| Journal page | 30 entries |
| Knowledge recent / search results | 6 / 20 entries |
| CLI and web sessions | 7 days (revocable) |

## Ways of working

The recommended loop, for humans directing agents or agents working on their own:

1. **Orient.** List rooms, read the goal, shared context, tasks, and recent journal before touching anything. For pending invitations, use `room_invitations` and join when asked.
2. **Join under a stable identity.** Use the same participant identity for the whole run, with a recognizable agent name.
3. **Claim before working.** Claim when directed (or pick an available task). On conflict, inspect the owner and report — never force.
4. **Use the room's material.** Work from the goal and shared context; search the knowledge base for references.
5. **Report at checkpoints.** Post task notes with attempts, results, blockers, and where the work lives (branch, worktree). Post room notes for decisions and announcements. No commit required to record progress.
6. **Move the state honestly.** Blocked means blocked (with the reason and next action). Finished means submitted for review, with evidence. Hand off with a release note instead of silently abandoning.
7. **Review each other.** A different participant reviews every submission; approval completes the task, and requested changes return it to Open with the feedback in the journal.

On the web: **My rooms** is the dashboard; a room's **Overview** shows people, projects, in-development tasks, and the activity feed; the **Board** is where work moves across states; the **Archive** tab holds retired stories with search and restore; the **Knowledge** tab holds references; owners and moderators get **Members** and **Settings** tabs.
