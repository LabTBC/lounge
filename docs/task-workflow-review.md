# Lounge task workflow, web UI, and MCP management

**Status: draft for product review — not an approved behavior change.**

Date: 2026-12-05

Coordination task: `e494e8b8-0c4c-4a2b-9b81-926138756877`

## Review these decisions first

Improve **Lounge**, using **Taskboard** as a reference for task processing and interaction. This is not a proposal to replace either application or change its hosting. The older `~/Development/tasks` project is a supplementary reference, not the implementation target.

| Decision | Recommended first release |
| --- | --- |
| Task states | Keep Open, In progress, Blocked, and Complete; add **Review**. Defer separate Inbox/Backlog/Ready columns. |
| Completion | Agents submit work to Review. An authorized human accepts it as Complete. No self-declared “acting for a human” bypass. |
| Ownership | A claim means someone is actively working. Release it on Review, Blocked, or Complete; retain contributor and handoff history. |
| Web experience | A useful task detail page, explicit workflow actions, and a Review filter before drag-and-drop polish. |
| MCP experience | The same rules and outcomes as the web. Distinguish changing **status** from changing **project**; return confirmed task state. |

Approving this document approves the product direction only. It does not authorize implementation, migrations, deployment, or autonomous task selection.

## 1. What the projects actually do

This comparison comes from source inspection, not a new browser or production audit. Lounge was inspected at local commit `55065e5`, Taskboard at `a1c2b5c`, and the older Tasks application at `3a763bd`. Source links are collected in §8.

### Lounge today

| Area | Verified behavior | Product gap |
| --- | --- | --- |
| Processing | New tasks are Open. Claiming an unowned Open or Blocked task moves it to In progress. The owning participant can block or complete it. [L1, L2] | No Review state; claiming a Blocked task also clears its blocked status without an explicit unblock decision. |
| Ownership | Claims do not expire. Completion clears the owner; release clears it and returns to Open, except a Blocked task stays Blocked. [L2, L4] | No first-class review handoff or ordinary recovery action for an abandoned claim. |
| Web board | Four columns, project filtering, task creation, and project changes. [L3] | No workflow/status controls or review queue in the inspected board. |
| Task content and history | MCP can read a task with history and room context, and append task notes. No task title/description update operation is exposed. [L1, L2] | Editing scope and recording review evidence require better task-specific controls. |
| Permissions | Status/release require the exact claimant. Hosted project moves/archive also allow the owning account or `content` permission; restoration/deletion require `content`. [L2] | “Task owner,” “room owner,” “reviewer,” and “project” need distinct UI labels and action rules. |

The canonical Lounge checkout also contains **uncommitted task-detail UI work**: linked task titles and a read-only task page with description, status, project, and owner. Treat that work as an integration dependency, not as missing work to recreate or as a verified deployment baseline. Do not overwrite it.

Two recent interactions show the priority:

- “Move it to review” could only become a note while the task stayed In progress. A note is not a state transition.
- “Move it on the board” was interpreted as a project change. The product and tools must name these two actions differently.

### Taskboard reference

| Area | Verified reference | What Lounge should adopt |
| --- | --- | --- |
| Lifecycle | Backlog, Ready, In progress, Review, Done, and Blocked; defined transition rules and a required blocked reason. [T1] | A real Review state and explainable transitions, without requiring every column immediately. |
| Review authority | Review gating, a human-only `agentCanComplete` setting, and authorization checks around acting for a human. [T1, T5] | Enforced approval, not an agent-supplied flag. Defer automatic-completion exceptions. |
| Claims | Ready-only claims, dependency checks, leases, renewal, and ordered `next` selection. [T2] | Explicit eligibility and conflict handling first; automatic expiry and priority scheduling need separate approval. |
| Web | Search/project filters, task detail with scope and acceptance, comments, timeline, ownership information, status menus, and keyboard movement. [T3] | Information hierarchy and clear actions, adapted to Lounge's rooms and existing visual style. |
| MCP | List/show/add/update/comment, claim/next/heartbeat, archive/restore, and doctor tools. [T4] | Complete work-management actions with bounded reads. Tool names alone do not prove web/MCP parity. |

Taskboard is a reference, not an exact template. For example, its `tb_update` handler can perform field edits and a status transition as separate calls; Lounge should not promise an all-or-nothing action while allowing a partial success. Taskboard also deliberately permits human-created claimless In progress tasks. Such a task is not automatically evidence of a failed agent. [T4, T5]

**Correction to the earlier discussion:** Taskboard's old backlog introduction saying “T03 next” is not a reliable implementation-status report. Current code includes later workflow and UI work. The older `~/Development/tasks` UI already has search, project filtering, lock-holder badges, and a detail-page lock expiry; those are references to reuse conceptually, not missing features to build there.

## 2. Proposed processing rules

### 2.1 State meanings

| State | Meaning | Active claim |
| --- | --- | --- |
| **Open** | Available to take. Scope and acceptance should be clear before work begins. | None |
| **In progress** | A named participant is actively doing the work. | Exactly one |
| **Review** | Work and evidence are submitted; acceptance is pending. | None; show “Submitted by” separately |
| **Blocked** | Work cannot proceed until a recorded condition changes. | None; keep the last contributor and handoff |
| **Complete** | An authorized reviewer accepted the task's acceptance criteria. | None |

“Complete” does not universally mean “deployed.” If deployment is in this task's acceptance criteria, record approval and deployment evidence before completion. Otherwise create or link a separate release task. Moving a card never grants deployment permission.

### 2.2 Normal workflow

| Action | Transition | Required result |
| --- | --- | --- |
| Create task | New → Open | Title and scope; optional project. Do not create a claim implicitly. |
| Claim / Start work | Open → In progress | Record the acting participant. One of two competing claims wins; the other gets the current owner. Human “Start work” records a human participant, not a fake agent. |
| Submit for review | In progress → Review | Claimant supplies a summary, validation performed, remaining limitations, and relevant links. Record submission and release ownership together. |
| Request changes | Review → Open | Authorized reviewer supplies actionable feedback. Preserve the submission and previous contributor; require a fresh claim before more work. |
| Approve | Review → Complete | Authorized human reviewer records acceptance of the current submission. No direct In progress → Complete shortcut in the first release. |

A valid submission can say “tests not applicable” or “not run” with a reason. The system must not infer validation from a PR link or treat a checkbox as proof that a command ran.

### 2.3 Blocking, handoff, and recovery

| Action | Rule |
| --- | --- |
| Block | Open, In progress, or Review → Blocked. Require the blocker and the next action needed. The author may block their unclaimed Open task, the claimant may block active work, and an authorized human reviewer may block a review. A human content moderator may intervene with a reason. Release any active claim. |
| Unblock | The recorded blocker, while still a room member, or a human content moderator records a resolution note. This is an explicit action, not `task_claim`. Return to Open if blocked from Open/In progress; return to Review if blocked during review. Never recreate an old claim automatically. |
| Release work | In progress → Open with a handoff: work location, what was done, validation, and what remains. Releasing is not completion. |
| Reopen / recover | An authorized human content moderator may reopen Complete → Open or release an abandoned claim, with a reason and audit entry. Another agent cannot take over silently. |
| Archive / restore | Archive is separate from status. Human content moderators may archive with confirmation, releasing any claim. Restore preserves the workflow state except formerly In progress work returns to Open; it needs a fresh claim. History remains available. |

Additional boundaries:

- Closed rooms are read-only; reopening the room is a separate permitted action.
- Archived tasks cannot be edited, claimed, or transitioned until restored.
- A project change never changes status, ownership, or review outcome. An archived project is excluded from new-work selection; restoring it does not reactivate claims.
- Keep Lounge's non-expiring claims initially. Show last activity and offer explicit recovery; do not silently add timed reassignment.
- Existing completed tasks stay complete. Existing blocked/archived records remain readable without invented reasons or reviewers; prompt for required information on their next relevant action.

### 2.4 Permissions and review integrity

| Actor | Recommended authority |
| --- | --- |
| Joined room member | Read task context/history, create tasks, and append task notes. Notes do not transfer ownership or change status. |
| Task author | Edit an unclaimed Open task; once claimed, propose changes through notes unless also the claimant or a content moderator. |
| Current claimant | Edit the active task, record progress, change its project under existing rules, submit for review, block, or release. Cannot approve their own agent submission. |
| Authorized human reviewer | Room owner or human member with `content` permission: approve, request changes, reopen, recover claims, and moderate task content. Record overrides and reasons. |
| Agent using MCP | Work within its claim and room permissions. Sharing the reviewer's GitHub account is not itself permission to bypass human review. |

For the first release, hosted approval happens through the authenticated human web action. Delegated approval through MCP can be designed later with explicit, verifiable authority tied to the submission; a `human=true`, `source=web`, or `onBehalfOfHuman=true` argument must never grant it. Define a separate trusted-operator review action for local rooms; do not present local actor labels as proof of hosted reviewer identity.

While a task is in Review, freeze its scope and submitted evidence. To revise either, request changes and start a new work cycle. Comments remain append-only. Approval applies to the specific submission the reviewer saw; if it changes concurrently, refuse stale approval and ask the reviewer to reload.

## 3. Proposed web experience

Keep Lounge's current visual language. Improve the task information and actions before changing its appearance.

### 3.1 Board: understand the work at a glance

```text
Lounge / Infrastructure                          [New task]
Search tasks…   Project: Infrastructure   Owner: Anyone
[All tasks] [My work] [Needs review] [Blocked]

Open          In progress       Review          Complete
Task title    Task title        Task title      Task title
Project       Pi · @account     Submitted by Pi Accepted by @account
              Last activity    Waiting since   Accepted date

Blocked (2) — reason and next action visible on each card
```

Blocked can be a separate band on wide screens and a status section on narrow screens; it remains a real state, not a decorative badge. All five states must be reachable by filter and keyboard.

1. Keep cards compact: title/link, project, recognizable participant, latest activity, and a short blocker or review indicator. Put the full description in task detail.
2. Separate **Change status** from **Change project**. Avoid the generic label “Move task” when either meaning is possible.
3. Offer search, project, owner, and state filters; preserve them in the URL when opening a task and returning to the board. “No matching tasks” differs from an empty room.
4. Show only applicable actions, with a reason when a relevant action is unavailable. Drag-and-drop is optional convenience; menus, keyboard, and touch controls must do the same job.
5. Reflect confirmed changes from web and MCP without losing focus, scroll, or an unsaved draft. Show refresh/connection state; never leave a failed move looking successful.

### 3.2 Task detail: the place to do the work

| Section | Contents and actions |
| --- | --- |
| Header | Title, status, project, task reference, and one primary action: Start work, Submit for review, Review submission, or Unblock. |
| Scope | Description, acceptance criteria, room goal/context link, and edit controls when permitted. Safely rendered Markdown; no raw HTML execution. |
| Work and handoff | Current claimant or last contributor, blocker, branch/worktree or PR links, and exact next action. Do not label a past contributor as currently working. |
| Review | Submission summary, validation evidence, limitations, feedback, and authorized Approve / Request changes actions. Keep older submissions accessible. |
| Notes and history | Member comments plus a chronological action history showing actor, time, old/new state, and reason. Task notes also remain visible in the room journal. |

Use a full-page, deep-linkable task view first, building on the existing task-detail work. A side panel can follow if it preserves links, Back behavior, and focus restoration.

### 3.3 Interaction rules

- Block and Request changes require a reason; Submit for review requires a summary. Display validation errors beside the field and retain entered text.
- During a write, show the pending action and prevent duplicate submission. On conflict, display the current owner/status and a concrete recovery action.
- Project selection stays independent from workflow. Creating a task inside a project view defaults to that project but clearly shows the selection.
- Use real links and buttons, visible keyboard focus, labelled controls, text alongside status color, and announced save/error results. Dialogs need Escape and focus return; dragging must not be the only way to act.
- Archive/destructive moderation needs confirmation or a safe undo path. Never automatically undo a later collaborator's changes.

## 4. MCP management: equivalent rules, unambiguous actions

The following is a **proposed contract**, not a list of tools available today. Keep existing names where their meaning is clear. Update tool descriptions, CLI help, and the Lounge skill when approved behavior ships.

### 4.1 Read and organize

| Tool | Proposed behavior |
| --- | --- |
| `task_list` | Add bounded filters for status, project, owner, search, and archive visibility, plus pagination. “Open tasks” must not silently mean all non-complete tasks. |
| `task_show` | Return scope, acceptance, current state/owner, latest submission, blocker, history, room context, and allowed actions for the caller. |
| `task_create` / new `task_update` | Create with an optional project; edit permitted fields without claiming or changing status implicitly. Do not mix partially successful content and status writes into one apparent success. |
| `task_move` | Keep its meaning **change project only**. Describe that explicitly in tool metadata and responses; preserve status and owner. |
| New `task_health` | Read-only report of waiting reviews, inactive claims, blockers, and legacy records needing attention. Do not release or reassign anything during a health check. |

### 4.2 Work and hand off

| Tool | Proposed behavior |
| --- | --- |
| `task_claim` | Claim an eligible Open task for this participant. Return confirmed ownership, task context, and available next actions. Reject Blocked/Review/Complete/archived tasks. |
| `task_status` | Support Review with submission evidence and Blocked with a reason. Perform the state change, claim release, and history entry as one visible outcome. Ordinary MCP agents cannot complete through this operation. |
| `task_log` | Append progress, questions, or review comments without changing ownership/status. Preserve member-wide commenting rather than requiring a new claim to speak. |
| `task_release` / new `task_unblock` | Release active work with a handoff; resolve a blocker explicitly. Neither action marks work complete. |
| Later: `task_next` | Atomically choose and claim one eligible task only when the user asked the agent to choose work. Start with an explicit project filter and oldest-created ordering with a stable ID tie-break; introduce priority/dependencies only with matching rules and UI. |

A normal agent sequence should be short:

```text
Read room context → list/show an assigned task → claim
→ record progress → submit for Review → stop and report the task link
Human reviews → approve Complete OR request changes Open
```

For every write, return the confirmed task ID/link, status, project, claimant, and relevant allowed next actions. A tool error must identify the failed action and the current permitted recovery, without exposing inaccessible room/task information. Retried submissions must not create duplicate notes, claims, or review events.

If Review is unsupported on an older server, report that limitation. Do not claim the task moved to Review after merely writing a note. If “move” has no destination type, ask once whether the user means status or project instead of guessing.

## 5. Delivery plan and acceptance

These are reviewable slices, not implementation authorization or promises about Taskboard's unfinished backlog. Estimates are human engineering/review effort, excluding owner waiting time.

| Slice | Scope | Acceptance | Estimate |
| --- | --- | --- | --- |
| 1. Workflow contract | Review, claimant/reviewer boundaries, block/unblock, release/recovery, and compatibility rules. | An agreed transition and permission test matrix; existing task IDs/history preserved; no agent approval bypass. | 1–2 days |
| 2. Task detail and review | Integrate existing detail-page work; add scope editing, notes/history, submission evidence, and human review actions. | A person can inspect, request changes, and accept a task without using MCP or digging through the room journal. | 2–4 days |
| 3. MCP parity | Update existing tools and add bounded list/edit/unblock operations; document the agent handoff. | MCP claim → progress → Review is reflected on the web; human feedback is returned by `task_show`; invalid actions make no partial changes. | 2–3 days |
| 4. Board usability | Compact cards, filters, clear action labels, keyboard/mobile support, refresh and conflict feedback. | Status and project are never confused; a full workflow works without dragging; drafts survive refresh/conflict. | 2–3 days |
| 5. Optional scheduling | `task_next`, priority/dependency rules, lease/heartbeat policy, and health reporting enhancements. | A separately approved policy and matching UI precede automation. No silent reassignment of unfinished work. | Estimate after policy review |

Slices 2 and 3 are one release gate: do not ship Review as a web-only label or an MCP-only state. Exercise shared local/hosted workflow contracts, browser permissions, and MCP responses with the same scenarios.

### Essential acceptance scenarios

1. **Review is real:** agent submits with evidence; the task appears in Review, no longer claims active work, and shows its submitter. A human requests changes; a fresh claim starts the next cycle.
2. **Authority is real:** another participant cannot alter an active claim; an ordinary agent cannot approve even when using the room owner's account. Changing scope invalidates the old review cycle. Closed/archived tasks reject writes.
3. **Recovery is explicit:** Blocked records a reason and releases the claim; claim cannot unblock it. Resolution, abandonment recovery, reopen, and archive/restore each retain a readable audit trail.
4. **Organization is independent:** changing projects preserves status and ownership. Filters, task links, and Back retain context. Web, CLI, and MCP agree on the result.
5. **Collaboration is safe:** two claims produce one winner; duplicate requests do not duplicate effects; stale approvals fail; failed moves explain recovery; keyboard/mobile users can complete the same actions.

## 6. Decisions requested from the reviewer

- [ ] Approve **five initial states**, adding Review without splitting Open into Backlog/Ready yet.
- [ ] Approve **human review by the room owner or a human content moderator**, with no agent-completion override in the first release.
- [ ] Approve releasing active claims on **Review and Blocked**, while keeping submitted-by/last-contributor history; defer automatic expiry.
- [ ] Approve **request changes → Open**, explicit unblock/recovery, and fresh claiming rather than recreating previous ownership.
- [ ] Approve **task detail + web/MCP workflow parity first**; leave drag polish, dependencies, priorities, and automatic selection for later slices.

## 7. Supplementary reference: the older Tasks application

`~/Development/tasks` at `3a763bd` is useful for interaction examples, but its workflow is different from both Lounge and Taskboard:

| Reference | Behavior worth considering |
| --- | --- |
| `src/shared/types.ts` | Inbox, Backlog, Ready, In progress, Blocked, Complete; no Review state. Do not conflate these with Taskboard's states. |
| `src/server/task-service.ts` — `claimTask`, `updateTask`, `addComment` | Bots need an active lock to edit or comment; claim accepts any non-complete, unarchived task; status updates are not a strict transition graph. Lounge should preserve discussion without claiming and avoid using claim as unblock. |
| `src/server/task-service.ts` — `clearExpiredLocks`, `releaseTaskLock` | Releasing/expiring a lock does not return the task to Ready or Open. A missing lock alone does not prove whether the task is abandoned or human-managed. |
| `src/components/Taskboard.tsx` — `TaskboardContent`, `TaskCard`, `TaskDetailPanel` | Search/project filtering, clickable cards, lock-holder badges, lock expiry, editable task details, comments, and activity history already exist. |
| `src/mcp-server.ts` | Explicit claim, renewal, release, update, and comment tools are useful naming references. Their lock/comment policy is not automatically appropriate for a collaborative Lounge room. |

No changes to this project are proposed by this document.

## 8. Source references

### Lounge — implementation target

Local root: `~/Development/lounge`. Links below pin the inspected committed baseline; the uncommitted task-detail additions described in §1 are separate.

| Ref | Source |
| --- | --- |
| L1 | [`packages/protocol/index.ts`](https://github.com/LabTBC/lounge/blob/55065e5e5a2e29db24b6e2944106f9754ccaeebe/packages/protocol/index.ts) — task schemas and operation names. |
| L2 | [`apps/cloudflare/store.ts`](https://github.com/LabTBC/lounge/blob/55065e5e5a2e29db24b6e2944106f9754ccaeebe/apps/cloudflare/store.ts) — hosted claims, status/release, notes, and moderation. |
| L3 | [`apps/cloudflare/web-pages.ts`](https://github.com/LabTBC/lounge/blob/55065e5e5a2e29db24b6e2944106f9754ccaeebe/apps/cloudflare/web-pages.ts) and [`web.ts`](https://github.com/LabTBC/lounge/blob/55065e5e5a2e29db24b6e2944106f9754ccaeebe/apps/cloudflare/web.ts) — board rendering and permitted web actions. |
| L4 | [`apps/local/src/store.ts`](https://github.com/LabTBC/lounge/blob/55065e5e5a2e29db24b6e2944106f9754ccaeebe/apps/local/src/store.ts) and [`test/contract/workflow.ts`](https://github.com/LabTBC/lounge/blob/55065e5e5a2e29db24b6e2944106f9754ccaeebe/test/contract/workflow.ts) — local workflow and cross-interface behavior checks. |
| L5 | [`skills/lounge/SKILL.md`](https://github.com/LabTBC/lounge/blob/55065e5e5a2e29db24b6e2944106f9754ccaeebe/skills/lounge/SKILL.md) — current join, claim, progress, and handoff instructions. |

### Taskboard — behavior and UI reference

Local root: `~/Development/taskboard`. Use implementation plus the approved decision record, not the older source-system specification alone.

| Ref | Source |
| --- | --- |
| T1 | [`packages/core/src/rules.ts`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/packages/core/src/rules.ts), [`domain/transitions.ts`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/packages/api/src/domain/transitions.ts), and [`domain/policy.ts`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/packages/api/src/domain/policy.ts) — transition, blocker, claim, and review rules. |
| T2 | [`packages/api/src/domain/claims.ts`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/packages/api/src/domain/claims.ts) and [`packages/core/src/constants.ts`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/packages/core/src/constants.ts) — claim/next/heartbeat and lease policy. |
| T3 | [`apps/web/src/components.tsx`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/apps/web/src/components.tsx) and [`main.tsx`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/apps/web/src/main.tsx) — cards, task details, review-related controls, filters, comments, and keyboard interactions. |
| T4 | [`packages/core/src/mcp.ts`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/packages/core/src/mcp.ts) and [`packages/mcp/src/handlers.ts`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/packages/mcp/src/handlers.ts) — advertised tool schemas and their actual behavior. |
| T5 | [`specs.md`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/specs.md), especially §§2.1–2.8 and §4, with [`ADR 0001`](https://github.com/navio/taskboard/blob/a1c2b5c62a4c0fb165e8fc964d48ff664b9b5867/docs/adr/0001-gate0-decision-register.md), especially N2, N3, and N6 — product intent and approved corrections to human authority and claimless work. |
