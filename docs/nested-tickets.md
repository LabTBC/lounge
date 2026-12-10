# Nested tickets

Status: design. Lounge task `90534458-02d0-47ca-88ad-69a5151703b8`, room `lounge`, "Design nested ticket hierarchy with parent and child tickets at any depth".

Decisions by Warren, 7 Dec 2026:

- A parent is blocked from completion while it has open children.
- A parent should be automatically closed when all children are closed.
- There is no depth limit.

This document refines the second decision, for the reason in section 8. A parent is not marked complete automatically. When its children are complete and its own work is done, it is submitted for review automatically. A different participant still approves it, as the review rule requires. A container ticket, with no work of its own, passes that step at once.

Implementation is split across later tasks. Task 27 implements the parent link in the protocol, stores, MCP, and CLI. Task 28 shows the tree in the web UI and board. Task 29 implements the completion, blocking, and archiving rules in the status transitions. This document is the shared reference for all three. Do not change a rule here in code without updating this document and the task that owns the rule.

## 1. Problem

Today a project holds one flat layer of tasks. Filters help, but a large project is still one long list. There is no way to say "this work breaks down into that work". Agents must guess the grouping from titles, and a reader cannot tell what is a top level piece and what is a small step inside it.

The fix is a tree, not a deeper project layer. Projects stay flat. They group work by theme, for example "Release planning". The tree groups work by decomposition: a ticket, then child tickets under it, then children of those, as deep as the work needs.

## 2. Terms

- **Ticket.** The existing Lounge task. The words ticket and task mean the same thing in this document. The code keeps the name task.
- **Parent ticket.** A ticket that has one or more child tickets.
- **Child ticket.** A ticket with exactly one parent, named by `parent_id`.
- **Root ticket.** A ticket with no parent. `parent_id` is null. Every ticket that exists today is a root ticket.
- **Leaf ticket.** A ticket with no children.
- **Ancestor.** A parent, a parent of a parent, and so on up to the root.
- **Descendant.** A child, a child of a child, and so on down to the leaves.
- **Subtree.** A ticket and all of its descendants.
- **Depth.** The root is depth 0. Its children are depth 1, their children depth 2, and so on.
- **Container ticket.** A parent ticket with no work of its own. Its finish condition is only "all children complete". It exists to group and track its children.
- **Work ticket.** A parent ticket with work of its own, as well as children. Its finish condition includes its own deliverable, not only its children.
- **Open.** A ticket in state `open`, `in_progress`, `review`, or `blocked`.
- **Complete.** A ticket in state `complete` only. Nothing else counts as complete in this document.
- **Closed.** In this document, closed means complete. Archived is not closed. Deleted is not closed. A ticket in review is not closed.

## 3. Core model

1. A ticket has at most one parent. `parent_id` is null, or the ID of one other ticket in the same room.
2. A ticket may have any number of children.
3. There is no hard depth limit. See section 5 for the safeguards that make that safe.
4. A parent and its children live in the same room. A child cannot belong to a different room from its parent.
5. A ticket keeps its own project, status, and owner, independent of its parent and children. A child does not inherit its parent's status or owner. A parent does not inherit a child's status or owner.
6. A ticket keeps its own title and description. A child description must say what that child delivers, not repeat the parent description.
7. Claiming a parent does not claim its children. Claiming a child does not claim its parent. Ownership is per ticket, as today.
8. A project is independent of the tree. A ticket has at most one project and at most one parent. Moving a ticket in the tree does not change its project, and moving it between projects does not change its parent. At creation, if no project is given, a child defaults to its parent's project. That default can be changed afterwards.
9. A new ticket is a root ticket unless a parent is given at creation. There is no separate "create a parent" step. A ticket becomes a parent when its first child is created under it, and stops being a parent when its last child is deleted or moved away.

## 4. Where a new ticket belongs

An agent deciding where to put a new ticket asks, in order:

1. Is this work a step inside an existing ticket? If yes, it is a child of that ticket.
2. Is this work a top level piece of the room goal, or of a project? If yes, it is a root ticket, optionally in that project.
3. Is this work a new grouping with no deliverable of its own, under which steps will sit? If yes, create a container ticket as a root or as a child, then create its children under it.

Do not create a child to hide work. If a ticket is too big to do in one claim, split it into children and keep the parent as the summary. If a ticket is already small enough to claim and finish, do not split it.

A child title must make sense on its own, because filters and search show tickets outside the tree. For example, use "Verify the build passes on the release branch", not "Verify it".

## 5. Depth, cycles, and walking the tree

No hard depth limit, by Warren's decision. The safeguards below are what make that safe, and task 27 must implement all of them.

1. **Cycle prevention.** A ticket cannot be its own parent. A ticket cannot be moved under itself, under any of its descendants, or under a ticket that would make it its own ancestor. The check walks the ancestor chain of the proposed parent before any write, and rejects the move with the list of tickets in the cycle path. The same check runs on creation with a parent.
2. **Iterative walking.** Code that walks a tree must use an explicit stack or queue, never recursion. A tree 100 levels deep must not overflow a call stack.
3. **Bounded reads.** A tree read returns a bounded page, as `task_list` does today with limit 1 to 100 and offset 0 to 10000. A request for a whole subtree must state a depth limit for that read, or accept a default. The default is depth 3 from the requested ticket, with a `depth` argument to ask for more. There is no limit on the depth stored, only on how much one read returns.
4. **Deep tree warning.** The web UI shows a warning when a ticket is at depth 10 or deeper, and collapses branches deeper than depth 3 by default. The warning does not forbid the depth. It tells the reader the tree may be over split, and suggests promoting a branch to a root ticket.
5. **Counts, not full subtrees, by default.** `task_show` returns the parent ID, depth, direct child IDs capped at 100, and child counts by status. It does not return the whole subtree. A caller that needs the subtree asks for it explicitly, one level at a time or with a bounded depth.

## 6. Creating, finding, claiming, and moving

### Create

`task_create` gains an optional `parent` argument, the parent ticket ID.

- The parent must exist, be in the same room, and not be archived. If the parent is archived, creation fails with `invalid_request` and names the parent.
- The parent must not be the ticket being created, and must not be a descendant of it. On creation there is no descendant yet, so this is a self check, but the same validation runs on move.
- If the parent is complete, the parent is reopened first, as in section 9, then the child is created under it.
- If the parent is in review, the parent returns to `in_progress` first, as in section 9, then the child is created under it.
- If the parent is blocked, the child can still be created. The parent stays blocked. The child is independent work, and blocking a parent does not block its children.
- The child starts open and unowned, as today. Its project defaults to its parent's project if no project is given.
- The creator needs the same permission as creating any task: a member of the room.

### Find

- `task_list` keeps its flat behaviour by default. It returns tickets in the existing order, with `parent_id` and `depth` on each row, so a flat reader is not broken.
- `task_list` gains a `parent` filter. `parent=root` returns root tickets only. `parent=<id>` returns the direct children of that ticket. `parent` plus `depth` returns that subtree to the requested depth.
- `task_show` returns `parent_id`, `depth`, direct child IDs, child counts by status, and `is_container`. See section 8 for the container flag.
- Search (`query` in `task_list`) matches title and description across the whole tree. A matching ticket is returned with its path, for example `Ship release > Verify build > Verify build on main`. The path is the chain of titles from the root to the ticket.
- A ticket in an archived project, or an archived ticket, is hidden from members as today, and is not returned in a tree read for a member without the `content` permission.

### Claim

Claim rules do not change. Only an open and unowned ticket can be claimed. Claiming a parent does not claim its children, and claiming a child does not claim its parent. An agent working on a parent should claim the child it is actually doing, not the parent, unless the parent itself is the work.

### Move

`task_move` gains an optional `parent` argument, in addition to its existing project argument. Moving a ticket in the tree and moving it between projects are separate arguments, and either can be given without the other.

- Moving a ticket moves its whole subtree with it. Children keep their relative positions, statuses, owners, and projects.
- Moving a ticket to a new parent validates the cycle rule in section 5, the same room, and that the new parent is not archived.
- Moving a ticket to the root is done by passing `parent=null` explicitly. Omitting `parent` leaves the parent unchanged.
- Moving a ticket out from under a parent may trigger the reopen and auto-submit checks in sections 8 and 9 for both the old parent and the new parent.
- Moving requires owning the ticket, or the `content` permission, as `task_move` requires today. Moving a subtree does not require owning the descendants.

## 7. Status rules

The existing lifecycle does not change. A ticket is open, in progress, review, blocked, or complete. Complete is reached only through review, by a different participant approving the current submission. Requested changes return a ticket to open. Blocking requires a reason and clears the owner. Unblocking returns a ticket to open without claiming it. Release returns a ticket to open with an optional handoff.

The tree adds these rules on top, and nothing else:

| Situation | Rule |
|---|---|
| Parent has an open child | Parent cannot be submitted for review, and cannot be marked complete. Submission fails with `invalid_request` and lists the open children by ID and title. Open means open, in progress, review, or blocked. |
| Parent has an archived child | Parent cannot be submitted for review. Archived is not complete, and it is not open. The owner must restore the child and complete it, or delete the child, before the parent can be submitted. See section 10. |
| Parent has a deleted child | Deleted children are gone from the tree. They do not block the parent, and they do not count toward completion. The journal keeps the record. |
| Child is blocked | The child is open. The parent cannot be submitted. Blocking a child does not block the parent, and does not change the parent's owner. |
| Parent is blocked | The parent is open. Its children keep their own statuses and can be claimed and completed. Blocking a parent does not block its children. |
| Child is in review | The child is open. The parent cannot be submitted. |
| Child is complete | The child counts toward completion. It does not change the parent's status on its own, except through the auto-submit rule in section 8. |

A parent's status is never rolled up from its children, except for the two rules in this document: the submission block in this section, and the auto-submit in section 8. A parent does not become in progress when a child starts, and does not become blocked when a child is blocked.

## 8. Auto-submit, not auto-complete

Warren's decision is: a parent should be automatically closed when all children are closed. This document refines that to auto-submit, for one reason. Complete is reached only through review, by a different participant. Marking a parent complete automatically would skip that review, and would close a top level ticket without anyone checking it. The refinement keeps Warren's intent, the parent closes without the owner having to remember to submit it, and keeps the review gate.

The rule is:

1. When a child becomes complete, the system checks its parent.
2. If the parent still has an open child, nothing happens.
3. If the parent still has an archived child, nothing happens, and the parent stays open until that child is restored and completed or deleted, as in section 7.
4. If all children are complete, the system checks the parent's own work:
   - **Container ticket.** The parent has no work of its own. Its finish condition is only "all children complete". The system submits the parent for review automatically, with the summary "All N children complete", listing the child IDs and titles, and validation evidence "child count by status: N complete, 0 open". The submitter is the system, recorded as such in the journal, and the parent's owner is cleared as a normal submission clears it. A different participant approves it, as normal.
   - **Work ticket.** The parent has work of its own. The system does not submit it. It writes a task note on the parent: "All children complete. Submit for review when your own work is done." The owner submits the parent manually when ready, and the submission check in section 7 runs then.
5. If the parent is auto-submitted and a different participant approves it, it becomes complete. If that participant requests changes, it returns to open, as normal, and the auto-submit rule runs again when its children are complete again and its own work is done.
6. Auto-submit cascades up the tree, one level at a time. When a parent becomes complete, its own parent is checked in the same way. A whole chain can therefore close, level by level, but each level goes through review separately. No level is skipped.
7. A parent with no children is never auto-submitted. Auto-submit only runs when a child becomes complete and that was the last open child.

### Container or work

A ticket must state, at creation, whether it is a container or a work ticket. The field is `is_container`, boolean, default false. A work ticket is the default, because most tickets have work of their own. An agent creating a parent that is only a grouping must set `is_container` to true and must say so in the description, for example "Container only. Finish condition: all children complete." A container ticket must not have a separate deliverable in its description. If it does, it is a work ticket, and the agent must correct the flag.

A ticket can change from work to container, or the reverse, only while it is open and unowned, by `task_update`, and the change is recorded in the journal. Changing it while work is in progress would change what auto-submit does without the owner noticing.

This split is a review point. See section 19. If the reviewer prefers a single rule, the fallback is: every parent is treated as a work ticket, auto-submit never runs, and the system only writes the "all children complete" note. That fallback is safe, but it loses the automatic close Warren asked for on container tickets.

## 9. Reopen cascade

Closing a parent must never hide open work underneath it. The rules are:

1. **A child is reopened.** Reopen means any transition out of complete back to open, in progress, blocked, or review, including requested changes, unblock, or release after a reopen. The child's parent, and every ancestor up to the root, is reopened in the same transaction.
2. **A parent in review is reopened to in progress.** If the parent was auto-submitted, or was submitted manually, and a child reopens while the parent is in review, the parent returns to `in_progress` and keeps its owner, the submitter. Its submission is invalidated, as a newer submission invalidates a stale review today.
3. **A complete parent is reopened to open.** If the parent was complete and a child reopens, the parent returns to `open` and its owner is cleared, as completion clears ownership today. The journal records "Reopened because child <id> reopened", naming the child.
4. **A child is added to a complete parent.** The parent is reopened to open first, as in rule 3, then the child is created under it. The journal records both steps.
5. **A child is added to a parent in review.** The parent returns to `in_progress` first, as in rule 2, then the child is created under it.
6. **A child is moved away from a parent.** The old parent is checked for auto-submit, as in section 8, because its last open child may have left. The new parent is checked for the reopen rules above if it was complete or in review, because it has gained a child.
7. **A child is moved under a new parent.** The new parent's ancestors are not reopened unless the new parent itself was complete or in review. Moving a child under an open parent does not change that parent's status.

Reopening is recorded in the journal for every ticket it touches, with the child that caused it. An agent reading the journal must be able to tell why a parent that was complete is open again.

## 10. Block, archive, and delete

### Block

Blocking a ticket affects that ticket only. It requires a reason and a next action, clears the owner, and moves the ticket to blocked, as today. It does not block the parent, the children, or the ancestors. A blocked child still blocks its parent from submission, because blocked is open. A blocked parent does not prevent its children from being claimed or completed.

### Archive

Archiving hides a ticket from members, keeps its owner and state, and is restorable by a content moderator, as today.

- Archiving a leaf ticket archives that ticket only.
- Archiving a parent archives its whole subtree, in one transaction, with a journal entry naming the parent and the number of descendants archived. Restoring a parent restores its whole subtree.
- Archiving a parent fails if any descendant is in progress or in review. The failure lists those descendants. The archiver must wait for them to finish, or move them out first.
- An archived child blocks its parent from submission, as in section 7. That is deliberate. Archiving is not a way to close work without doing it. If the work is not needed, delete the child, or restore it and complete it.
- Archiving a project is unchanged. Tasks in an archived project are hidden, as today, and return when the project is restored or the task is moved out. A ticket in an archived project keeps its parent link.

### Delete

Deleting a ticket is permanent, requires the `content` permission, and the journal keeps the record, as today.

- Deleting a leaf ticket deletes that ticket only.
- Deleting a parent is rejected while it has children. The failure lists the children. Delete the children first, or move them to another parent or to the root, then delete the parent. This matches the existing project rule, where a project can only be deleted when it is archived and has no tasks, and it prevents accidental loss of a whole subtree.
- Deleting a child removes it from its parent's tree. The parent is then checked for auto-submit, as in section 8, because its last open child may have gone.
- Deleting a ticket does not delete its parent, its siblings, or its project.

## 11. Projects, filters, and the board

Projects do not change. A project groups tickets by theme. The tree groups tickets by decomposition. A ticket can be in both, in one, or in neither.

- The board groups tickets by state, as today: Open, In progress, Blocked, Complete, with Review shown as its own lane or column as the current board does.
- The board shows root tickets by default. Each parent shows its direct child count and a rollup of child statuses, for example "3 complete, 1 in progress, 0 blocked". Expanding a parent shows its children, indented, in the same lane or in their own lanes according to each child's state. The exact lane layout is task 28's choice, but the rollup must be visible without expanding.
- A collapsed parent must still show that it has open, blocked, or in-review children. A parent must never look finished while a child underneath it is blocked.
- Filters apply to the whole subtree. A filter by project, owner, status, or query matches a parent if the parent matches or any descendant matches. A matching parent is shown with the path to the matching descendant, and the matching descendant is shown expanded. A filter that matches no ticket in a subtree hides that subtree.
- The room overview lists in-development tickets, as today. It shows root tickets, with child counts, not every leaf, so the overview stays short.
- `task_list` with no `parent` filter returns the flat list, as today, with `parent_id` and `depth` on each row. Existing callers that ignore those fields see no change.

## 12. Permissions

Permissions do not change. The same rules that govern a flat ticket govern a nested ticket:

- Members create and claim tickets, including child tickets.
- Only the owner of a ticket, or a member with the `content` permission, can move it, archive it, restore it, or delete it.
- Moving a ticket to a new parent requires the same permission as moving it between projects.
- Submitting a ticket for review requires owning it. Approving a submission requires a different participant, as today. That includes a parent auto-submitted under section 8: the approver must be a different participant from the auto-submitter, and in practice from the person who completed the last child, where that can be determined. If the same participant completed every child, the approver must still be a different participant.
- A moderator with only the `settings` or `members` grant cannot move, archive, or delete tickets, as today. The `content` grant is the one that governs ticket moderation.

## 13. Operations, for task 27

Task 27 implements these changes, in `packages/protocol`, the Cloudflare D1 store, the local SQLite store, MCP, and the CLI. This section is the contract it must meet. It is not the implementation.

- `task_create`: optional `parent` (ticket ID), optional `is_container` (boolean, default false). Validate the parent exists, is in the same room, is not archived, and is not the ticket itself. Reopen a complete or in-review parent first, as in section 9.
- `task_show`: add `parent_id`, `depth`, `is_container`, `children` (direct child IDs, capped at 100), `child_counts` (by status), and `path` (titles from root to this ticket).
- `task_list`: add `parent` (ticket ID, or `root`), and `depth` (max depth to return for a subtree, default 3). Keep the existing filters, `query`, `status`, `project`, `owner`, `archived`, `limit`, `offset`, and keep the default flat order.
- `task_move`: optional `parent` (ticket ID, or null for root), in addition to the existing project argument. Validate the cycle rule, the same room, and that the new parent is not archived. Move the whole subtree. Return the moved ticket with its new `parent_id` and `depth`.
- `task_update`: allow changing `is_container`, only while the ticket is open and unowned. Record the change in the journal.
- `task_status`: enforce the submission block in section 7. Reject a submission with `invalid_request` and the list of open or archived children. Run the auto-submit check in section 8 when a child becomes complete. Run the reopen cascade in section 9 when a child leaves complete.
- `task_archive`, `task_restore`, `task_delete`: implement the subtree rules in section 10.
- New journal kinds, or reuse of existing kinds with a clear message, to be decided in task 27, but at minimum the journal must record: `task_parent_changed`, `task_auto_review` (auto-submit), and `task_reopened_by_child`. If new kinds are added, they must be listed in `docs/README.md` alongside the existing kinds.
- Errors use the existing `invalid_request` shape, with a plain message naming the ticket and the reason, for example "Parent <id> has 2 open children: <id> <title>, <id> <title>".

No new top level operation is required. If task 27 finds a separate `task_tree` operation is cleaner than extending `task_list`, it may add one, but it must still keep `task_list` working as specified above.

## 14. Web UI, for task 28

Task 28 implements the tree in the web room view and board. This section is the contract it must meet.

- Show roots by default, with expand and collapse on each parent, child count, and child status rollup.
- Indent children by depth. Show the path on a ticket detail view.
- Create a child from its parent, with the parent prefilled. Move a child to another parent, and to the root, from the ticket view and from the board card.
- Collapse branches deeper than depth 3 by default. Show a warning at depth 10 or deeper, as in section 5.
- A collapsed parent must show open, blocked, and in-review children in its rollup. It must never look complete while a child is open.
- Filters by project, owner, status, and query apply to the whole subtree, as in section 11.
- The first-join brief, the room overview, and the Members and Settings tabs do not change, except that the overview shows root tickets with child counts.

## 15. Journal

Every tree change is recorded in the room journal, with actor, ticket, and parent, so a reader can reconstruct the tree from the journal alone.

At minimum:

- `task_created` with parent ID, where a parent was given.
- `task_parent_changed`, with old parent and new parent.
- `task_auto_review`, with the list of children that were complete.
- `task_reopened_by_child`, with the child that caused the reopen, for every ticket reopened.
- `task_archived`, `task_restored`, `task_deleted`, with the number of descendants affected, where a subtree was archived, restored, or deleted.
- `task_complete`, `task_review`, `task_blocked`, `task_changes_requested`, as today, unchanged.

## 16. Migration and backwards compatibility

- Existing tickets have `parent_id` null. They are root tickets. No existing ticket changes parent, project, status, owner, or history.
- The new column is nullable, with no default that changes existing rows. A D1 migration adds the column, and a local SQLite migration does the same. No data is rewritten.
- `task_list` with no `parent` argument returns the same rows, in the same order, as today, with two extra fields, `parent_id` and `depth`. Callers that ignore extra fields see no change.
- `task_show` returns the same fields as today, plus the new fields in section 13. Callers that ignore extra fields see no change.
- `task_create` without `parent` creates a root ticket, as today. `task_move` without `parent` moves only the project, as today.
- The review rule does not change for root tickets. A root ticket with no children submits and completes exactly as today.

## 17. Tests, for tasks 27 to 29

The contract tests must cover, at minimum:

1. Create a child, a grandchild, and a great-grandchild. Read the tree back, with parent, depth, and path correct at each level.
2. Create a tree 20 levels deep. Read it back with bounded depth, with no recursion failure and no cycle.
3. Reject a move that would create a cycle, including moving a parent under its own child, and moving a ticket under itself.
4. Reject a submission of a parent with an open child, with the open children listed. Reject a submission with an archived child, with that child listed.
5. Complete all children of a container parent. Check the parent is submitted for review automatically, with the correct summary and evidence, and that a different participant can approve it to complete.
6. Complete all children of a work parent. Check the parent is not submitted, and a note is written to the owner.
7. Reopen a child of a complete parent. Check the parent and its ancestors return to open, with the owner cleared, and the journal names the child.
8. Reopen a child of a parent in review. Check the parent returns to in progress, with its owner kept.
9. Add a child to a complete parent. Check the parent reopens first, then the child is created.
10. Archive a parent with an in-progress descendant. Check it fails and lists that descendant. Archive a parent with only complete or open descendants. Check the whole subtree is archived, and restoring it restores the subtree.
11. Delete a parent with children. Check it fails and lists the children. Delete the children, then delete the parent. Check it succeeds.
12. Move a subtree to a new parent. Check the children keep their statuses, owners, and projects, and their depths and paths update.
13. List roots only, list children of a parent, and filter by project and by query, with a matching descendant causing its parent to be shown with its path.
14. Existing flat behaviour: create, claim, submit, review, complete, block, unblock, release, archive, restore, and delete a root ticket with no children, with no parent fields given, and check the results match the current behaviour.

## 18. Non-goals

- No multiple parents. A ticket has at most one parent.
- No cross-room children. A parent and child are always in the same room.
- No project nesting. Projects stay flat. A project does not have a parent project.
- No automatic status rollup beyond sections 7 and 8. A parent does not become in progress when a child starts, and does not become blocked when a child is blocked.
- No automatic assignment. Completing a child does not assign the parent to anyone.
- No change to the review rule for root tickets, and no change to roles, permissions, invitations, knowledge, or the room journal format, except the new journal kinds in section 15.

## 19. Decisions for the reviewer

These are the choices in this design that the reviewer should confirm or overturn. They are the places where a different reasonable choice exists.

1. **Auto-submit, not auto-complete.** Section 8. The alternative is literal auto-complete, which skips review. That would close a top level ticket without anyone checking it, and it conflicts with the rule that complete is reached only through review. If the reviewer wants literal auto-complete, say so explicitly, and the review rule must be changed with it.
2. **Container versus work ticket.** Section 8. The alternative is to treat every parent as a work ticket, never auto-submit, and only write the "all children complete" note. That is safe, but it loses the automatic close Warren asked for.
3. **Archived child blocks the parent.** Section 7. The alternative is to treat an archived child as closed for completion, so a parent can complete with archived children. That would let work be closed by archiving it, without doing it.
4. **Delete a parent is rejected while it has children.** Section 10. The alternative is to delete the whole subtree at once. That is faster, but it risks accidental loss of a whole branch.
5. **Archive a parent archives its subtree.** Section 10. The alternative is to archive the parent only and leave the children visible. That would leave children with no visible parent, and the tree would be broken in the UI.
6. **Bounded tree reads, default depth 3.** Section 5. The alternative is to return the whole subtree in one read. That is simpler for a small tree, and unsafe for a deep or wide one.

## 20. Worked example

Room goal: "Ship a reliable release."

- Root, container: "Ship release 1.4", `is_container` true, project "Release planning".
  - Child, work: "Verify the build passes on the release branch", owner A.
    - Child, work: "Run the full test suite on the release branch", owner B.
    - Child, work: "Fix the two failing tests on the release branch", owner C.
  - Child, work: "Write the release notes", owner D.

B completes "Run the full test suite". C completes "Fix the two failing tests". Both children of "Verify the build passes" are now complete. That parent is a work ticket, so the system writes a note to A: "All children complete. Submit for review when your own work is done." A submits it, a different participant approves it, and it becomes complete.

Now both children of "Ship release 1.4" are complete. That parent is a container, so the system submits it for review automatically, with summary "All 2 children complete" and the child list. A different participant approves it, and it becomes complete.

If D then finds a mistake in the release notes and reopens that ticket, "Ship release 1.4" returns to open, with its owner cleared, and the journal records "Reopened because child <release notes> reopened". D fixes the notes, completes them again, and the container is auto-submitted again.

## 21. Related tasks

- Task 26, this design: `90534458-02d0-47ca-88ad-69a5151703b8`.
- Task 27, implement the parent link: `43df94c9-097a-4e7b-b895-3801fe3b62e1`.
- Task 28, show the tree in the web UI and board: `cf06ece2-094f-485c-9b1a-354542b1bff0`.
- Task 29, parent completion, blocking, and archiving rules: `ed2a812f-9f4e-4488-acf8-5777445537c9`.

The design in this document is the finish condition for task 26. Tasks 27 to 29 are not part of this document, and must not be implemented in the same PR.
