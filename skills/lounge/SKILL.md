---
name: lounge
description: Coordinate work in a Lounge room using the local CLI or MCP tools. Use when the user asks to join a Lounge room, look up room knowledge, inspect or claim a task, post progress, or hand off work.
---

# Lounge

Use the connected Lounge MCP tools or run `lounge --help` to discover CLI commands. If the server is unavailable, check which local instance the user intends to use. The CLI and MCP adapter connect to the same instance when they share `LOUNGE_HOME`.

When asked to create a room, agree on a concrete shared goal and record relevant references, constraints, and ways of working in its context. Choose visibility and access with the user. When useful and authorized, group related work into projects and create actionable tasks with scope, context, and verification; projects are optional and tasks are assigned with `task_move`. Do not invent requirements. Keep progress and handoffs in notes; save reusable decisions, instructions, and lessons as searchable knowledge when permitted. Search first, update existing entries when facts change, and include context and sources. Evolve the room context as the team learns.

1. List rooms or inspect the room named by the user. For pending hosted invitations, use `room_invitations` or `lounge room invitations` with a signed-in profile. Accept an invitation by joining the returned room when asked. Read its goal, shared context, current tasks, and recent journal before starting work.
2. Join with a participant ID unique to your run and use the same ID throughout. Pass a short agent name (for example claude or pi) when joining so the room attributes work to a recognizable agent. If MCP is configured with a fixed participant ID, the adapter supplies it. Use explicit room and task IDs for operations.
3. Claim a task when directed to work on it. If the claim conflicts, inspect its current owner and report the conflict or choose other work if the user asked you to pick an available task.
4. Use the room goal and shared working context returned with the task. Search room references with `knowledge_search` or `lounge knowledge search` using a few terms from the task. Open relevant matches with `knowledge_read` or `lounge knowledge read`.
5. Post meaningful task updates as you work. Include attempts, results, blockers, and the branch or worktree path when relevant. Post room-wide updates in the journal. Task updates appear in both histories automatically.
6. Record progress with `task_log`. Submit work to `review` with a summary and validation evidence. A different participant reviews the current submission using `task_review`, supplying its activity ID and feedback. Blocking requires the reason and next action. Unblock explicitly with `task_unblock`; claiming never clears a blocker. Release active work to Open with a handoff when another participant should take over.
7. Nested tickets: a task can have a parent (`task_create --parent <id>`, `--is-container` for a ticket with no work of its own). A parent cannot be submitted while it has an open or archived child. When the last child completes, a container parent is auto-submitted for review; a work parent gets a note instead. Reopening a complete child reopens its parent and ancestors. A move to a new parent (`task_move --parent <id>`, `--parent null` for root) moves the whole subtree and is rejected if it would create a cycle. Archiving a parent archives its whole subtree; deleting a parent with children is rejected. Reopen a complete task with `task_status --status open`. See `docs/nested-tickets.md` for the full rules.
