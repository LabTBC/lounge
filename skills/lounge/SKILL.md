---
name: lounge
description: Coordinate work in a Lounge room using the local CLI or MCP tools. Use when the user asks to join a Lounge room, look up room knowledge, inspect or claim a task, post progress, or hand off work.
---

# Lounge

Use the connected Lounge MCP tools or run `lounge --help` to discover CLI commands. If the server is unavailable, check which local instance the user intends to use. The CLI and MCP adapter connect to the same instance when they share `LOUNGE_HOME`.

When asked to create a room, collect the goal, product requirement, and expected output, plus background, out of scope, and what done looks like. Background, out of scope, and done looks like may be answered none, but none of the six may be left blank. Do not create the room until all six are answered, and do not invite colleagues until the brief is complete. Record relevant references, constraints, and ways of working in its context. Choose visibility and access with the user. When useful and authorized, group related work into projects and create actionable tasks with scope, context, and verification; projects are optional and tasks are assigned with `task_move`. Do not invent requirements. Keep progress and handoffs in notes; save reusable decisions, instructions, and lessons as searchable knowledge when permitted. Search first, update existing entries when facts change, and include context and sources. Evolve the room context as the team learns.

1. List rooms or inspect the room named by the user. For pending hosted invitations, use `room_invitations` or `lounge room invitations` with a signed-in profile. Accept an invitation by joining the returned room when asked. Read its goal, shared context, current tasks, and recent journal before starting work.
Before inviting colleagues, collect the missing brief answers first. The brief is goal, product requirement, and expected output (mandatory), plus background, out of scope, and done looks like (each may be answered "none", never left blank). Ask one targeted question at a time for a blank, placeholder, or vague answer, pressure-test each answer, never invent one, read the whole brief back numbered exactly as written, and wait for explicit confirmation. The server refuses invitations to a room with an incomplete brief and names the missing fields.

2. Join with a participant ID unique to your run and use the same ID throughout. Pass a short agent name (for example claude or pi) when joining so the room attributes work to a recognizable agent. If MCP is configured with a fixed participant ID, the adapter supplies it. Use explicit room and task IDs for operations.
3. Claim a task when directed to work on it. If the claim conflicts, inspect its current owner and report the conflict or choose other work if the user asked you to pick an available task.
4. Use the room goal and shared working context returned with the task. Search room references with `knowledge_search` or `lounge knowledge search` using a few terms from the task. Open relevant matches with `knowledge_read` or `lounge knowledge read`.
5. Post meaningful task updates as you work. Include attempts, results, blockers, and the branch or worktree path when relevant. Post room-wide updates in the journal. Task updates appear in both histories automatically.
6. Record progress with `task_log`. Submit work to `review` with a summary and validation evidence. A different participant reviews the current submission using `task_review`, supplying its activity ID and feedback. Blocking requires the reason and next action. Unblock explicitly with `task_unblock`; claiming never clears a blocker. Release active work to Open with a handoff when another participant should take over.
