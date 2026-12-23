import { expect } from "bun:test";

// Contract tests for nested tickets (design docs/nested-tickets.md, section 17).
// Runs against the local CLI instance and, via cloudflare.test.ts, the hosted D1 store.
type Client = (...args: string[]) => Promise<{ exit: number; data: any }>;

export async function verifyNestedTickets(cli: Client) {
  async function ok(...args: string[]) {
    const result = await cli(...args);
    if (result.exit !== 0) throw new Error(`CLI ${args.join(" ")} failed: ${JSON.stringify(result)}`);
    return result.data;
  }
  async function fails(...args: string[]) {
    const result = await cli(...args);
    expect(result.exit).not.toBe(0);
    return result.data;
  }

  const tag = crypto.randomUUID().slice(0, 8);
  const room = `nested-${tag}`;
  const A = "agent-a";
  const B = "agent-b";
  const R = ["--room", room];
  await ok("room", "create", ...R, "--name", "Nested tickets", "--goal", "Check parent and child links",
    "--product-requirement", "Exercise parent and child ticket links end to end", "--expected-output", "Nested contract tests pass on both backends",
    "--background", "Task 43df94c9 needs the mandatory room brief", "--out-of-scope", "none", "--done-looks-like", "All nested-ticket rules verified");
  await ok("room", "join", ...R, "--actor", A);
  await ok("room", "join", ...R, "--actor", B);
  const taskArgs = (id: string) => [...R, "--task", id];
  const show = (id: string) => ok("task", "show", ...taskArgs(id));
  const reviewMessage = "Summary: work done; validation: contract run";

  async function completeTask(id: string) {
    await ok("task", "claim", ...taskArgs(id), "--actor", A);
    await ok("task", "status", ...taskArgs(id), "--actor", A, "--status", "review", "--message", reviewMessage);
    const shown = await show(id);
    const submission = String(shown.activity.at(-1).id);
    await ok("task", "review", ...taskArgs(id), "--actor", B, "--submission", submission, "--decision", "approve", "--message", "Reviewed");
    return show(id);
  }

  // 14. Flat behaviour: a root ticket with no parent fields behaves as before.
  const flat = await ok("task", "create", ...R, "--actor", A, "--title", "Flat root");
  expect(flat).toMatchObject({ status: "open", owner: null, parent_id: null, depth: 0, is_container: false, children: [] });
  expect(flat.child_counts).toMatchObject({ total: 0 });
  expect((await ok("task", "list", ...R)).tasks.map((row: any) => row.id)).toContain(flat.id);

  // 1. Create child, grandchild, great-grandchild; read the tree back.
  const parent = await ok("task", "create", ...R, "--actor", A, "--title", "Parent work", "--is-container");
  const child = await ok("task", "create", ...R, "--actor", A, "--title", "Child work", "--parent", parent.id);
  const grand = await ok("task", "create", ...R, "--actor", A, "--title", "Grandchild work", "--parent", child.id);
  const great = await ok("task", "create", ...R, "--actor", A, "--title", "Great-grandchild work", "--parent", grand.id);
  expect(child).toMatchObject({ parent_id: parent.id, depth: 1 });
  expect(await show(grand.id)).toMatchObject({ parent_id: child.id, depth: 2, path: ["Parent work", "Child work", "Grandchild work"] });
  expect(await show(great.id)).toMatchObject({ parent_id: grand.id, depth: 3 });
  const parentShown = await show(parent.id);
  expect(parentShown.children).toEqual([child.id]);
  expect(parentShown.child_counts).toMatchObject({ total: 1, open: 1 });
  expect(parentShown.is_container).toBe(true);
  expect(parentShown).toMatchObject({ derived: true, workflow_status: "open", review_ready: false });
  expect((await fails("task", "claim", ...taskArgs(parent.id), "--actor", A)).code).toBe("invalid_request");

  // Derived roll-up and journal use the same status in list/show and record
  // only an actual transition, recursively, with the triggering child's ID.
  const rollRoot = await ok("task", "create", ...R, "--actor", A, "--title", "Roll-up grandparent", "--is-container");
  const rollParent = await ok("task", "create", ...R, "--actor", A, "--title", "Username fixture", "--parent", rollRoot.id, "--is-container");
  const rollChildren: any[] = [];
  for (let i = 0; i < 5; i++) rollChildren.push(await ok("task", "create", ...R, "--actor", A, "--title", `Username child ${i}`, "--parent", rollParent.id));
  const transitions = async (id: string) => (await show(id)).activity.filter((entry: any) => entry.kind === "task_container_status_changed");
  expect(await transitions(rollRoot.id)).toHaveLength(0);
  await ok("task", "claim", ...taskArgs(rollChildren[0].id), "--actor", A);
  expect(await show(rollRoot.id)).toMatchObject({ status: "in_progress", owner: null });
  expect((await transitions(rollRoot.id))[0].message).toContain(rollChildren[0].id);
  await Promise.all([ok("task", "claim", ...taskArgs(rollChildren[1].id), "--actor", A), ok("task", "claim", ...taskArgs(rollChildren[2].id), "--actor", B)]);
  await Promise.all([ok("task", "claim", ...taskArgs(rollChildren[3].id), "--actor", A), ok("task", "claim", ...taskArgs(rollChildren[4].id), "--actor", B)]);
  await ok("task", "status", ...taskArgs(rollChildren[3].id), "--actor", A, "--status", "review", "--message", reviewMessage);
  await ok("task", "status", ...taskArgs(rollChildren[4].id), "--actor", B, "--status", "review", "--message", reviewMessage);
  expect(await show(rollParent.id)).toMatchObject({ status: "in_progress", owner: null, child_counts: { in_progress: 3, review: 2 }, review_ready: false });
  expect(await transitions(rollParent.id)).toHaveLength(1);
  expect(await transitions(rollRoot.id)).toHaveLength(1);
  const blockedApproval = await fails("task", "review", ...taskArgs(rollParent.id), "--actor", B, "--submission", "1", "--decision", "approve", "--message", "Cannot approve incomplete container");
  expect(blockedApproval.message).toContain(rollChildren[0].id);
  await ok("task", "release", ...taskArgs(rollChildren[0].id), "--actor", A);
  expect(await transitions(rollParent.id)).toHaveLength(1);
  await ok("task", "claim", ...taskArgs(rollChildren[0].id), "--actor", A);
  await ok("task", "status", ...taskArgs(rollChildren[0].id), "--actor", A, "--status", "blocked", "--message", "Waiting for a decision");
  await ok("task", "unblock", ...taskArgs(rollChildren[0].id), "--actor", B, "--message", "Decision made");
  expect(await transitions(rollParent.id)).toHaveLength(1);
  const mover = await ok("task", "create", ...R, "--actor", A, "--title", "Moving container", "--is-container");
  const target = await ok("task", "create", ...R, "--actor", A, "--title", "Destination container", "--is-container");
  const movingChild = await ok("task", "create", ...R, "--actor", A, "--title", "Moving child", "--parent", mover.id);
  await ok("task", "archive", ...taskArgs(movingChild.id), "--actor", A);
  expect(await show(mover.id)).toMatchObject({ status: "blocked" });
  await ok("task", "restore", ...taskArgs(movingChild.id), "--actor", A);
  expect(await show(mover.id)).toMatchObject({ status: "open" });
  await ok("task", "claim", ...taskArgs(movingChild.id), "--actor", A);
  await ok("task", "move", ...taskArgs(movingChild.id), "--actor", A, "--parent", target.id);
  expect(await show(mover.id)).toMatchObject({ status: "open" });
  expect(await show(target.id)).toMatchObject({ status: "in_progress" });
  expect((await transitions(target.id)).at(-1).message).toContain("moved between parents");
  await ok("task", "status", ...taskArgs(movingChild.id), "--actor", A, "--status", "blocked", "--message", "Waiting for part");
  expect(await show(target.id)).toMatchObject({ status: "blocked" });
  await ok("task", "delete", ...taskArgs(movingChild.id), "--actor", A);
  expect(await show(target.id)).toMatchObject({ status: "open" });
  expect((await transitions(target.id)).at(-1).message).toContain("deleted");

  // 2. A tree 20 levels deep reads back with bounded depth, no recursion failure.
  let previous = await ok("task", "create", ...R, "--actor", A, "--title", "Deep root");
  const deepIds = [previous.id];
  for (let level = 1; level <= 20; level += 1) {
    previous = await ok("task", "create", ...R, "--actor", A, "--title", `Deep level ${level}`, "--parent", previous.id);
    deepIds.push(previous.id);
  }
  expect(await show(previous.id)).toMatchObject({ depth: 20 });
  const bounded = (await ok("task", "list", ...R, "--parent", deepIds[0], "--limit", "100")).tasks;
  expect(bounded.map((row: any) => row.depth)).toEqual([1, 2, 3]);
  const full = (await ok("task", "list", ...R, "--parent", deepIds[0], "--depth", "20", "--limit", "100")).tasks;
  expect(full).toHaveLength(20);
  expect(full.at(-1)).toMatchObject({ id: deepIds[20], depth: 20 });

  // 3. Reject a move that would create a cycle.
  expect((await fails("task", "move", ...taskArgs(parent.id), "--actor", A, "--parent", child.id)).code).toBe("invalid_request");
  expect((await fails("task", "move", ...taskArgs(parent.id), "--actor", A, "--parent", parent.id)).code).toBe("invalid_request");
  expect((await fails("task", "move", ...taskArgs(parent.id), "--actor", A, "--parent", great.id)).code).toBe("invalid_request");

  // 4. A parent cannot be submitted with an open child, or with an archived child.
  const blockedParent = await ok("task", "create", ...R, "--actor", A, "--title", "Blocked parent");
  const blockedChild = await ok("task", "create", ...R, "--actor", A, "--title", "Blocking child", "--parent", blockedParent.id);
  await ok("task", "claim", ...taskArgs(blockedParent.id), "--actor", A);
  const openBlock = await fails("task", "status", ...taskArgs(blockedParent.id), "--actor", A, "--status", "review", "--message", reviewMessage);
  expect(openBlock.code).toBe("invalid_request");
  expect(openBlock.message).toContain(blockedChild.id);
  await ok("task", "archive", ...taskArgs(blockedChild.id), "--actor", A);
  const archivedBlock = await fails("task", "status", ...taskArgs(blockedParent.id), "--actor", A, "--status", "review", "--message", reviewMessage);
  expect(archivedBlock.code).toBe("invalid_request");
  expect(archivedBlock.message).toContain(blockedChild.id);
  await ok("task", "restore", ...taskArgs(blockedChild.id), "--actor", A);
  await completeTask(blockedChild.id);
  const submitted = await ok("task", "status", ...taskArgs(blockedParent.id), "--actor", A, "--status", "review", "--message", reviewMessage);
  expect(submitted).toMatchObject({ status: "review" });

  // 5. Completing all children auto-submits a container parent for review.
  const container = await ok("task", "create", ...R, "--actor", A, "--title", "Container parent", "--is-container");
  const c1 = await ok("task", "create", ...R, "--actor", A, "--title", "Container child one", "--parent", container.id);
  const c2 = await ok("task", "create", ...R, "--actor", A, "--title", "Container child two", "--parent", container.id);
  await completeTask(c1.id);
  expect(await show(container.id)).toMatchObject({ status: "in_progress", workflow_status: "open", review_ready: false });
  expect((await ok("task", "list", ...R, "--status", "in_progress")).tasks.map((row: any) => row.id)).toContain(container.id);
  expect((await ok("task", "list", ...R, "--status", "open")).tasks.map((row: any) => row.id)).not.toContain(container.id);
  await completeTask(c2.id);
  const autoSubmitted = await show(container.id);
  expect(autoSubmitted).toMatchObject({ status: "review", owner: null, review_ready: true });
  const autoReview = autoSubmitted.activity.find((entry: any) => entry.kind === "task_auto_review");
  expect(autoReview.message).toContain("All 2 children complete");
  const containerSubmission = autoSubmitted.activity.filter((entry: any) => entry.kind === "task_review").at(-1);
  expect(containerSubmission.message).toContain("All 2 children complete");
  expect(containerSubmission.message).toContain("child count by status: 2 complete, 0 open");
  await ok("task", "review", ...taskArgs(container.id), "--actor", B, "--submission", String(containerSubmission.id), "--decision", "approve", "--message", "Approved");
  expect(await show(container.id)).toMatchObject({ status: "complete" });

  // 6. Completing all children of a work parent only writes a note; it is not submitted.
  const workParent = await ok("task", "create", ...R, "--actor", A, "--title", "Work parent");
  const workChild = await ok("task", "create", ...R, "--actor", A, "--title", "Work child", "--parent", workParent.id);
  await completeTask(workChild.id);
  const workShown = await show(workParent.id);
  expect(workShown).toMatchObject({ status: "open" });
  expect(workShown.activity.some((entry: any) => entry.kind === "task_note" && entry.message.includes("All children complete. Submit for review when your own work is done."))).toBe(true);

  // 7 and 8. Reopen cascade: a reopened child reopens its parent and ancestors.
  const root3 = await ok("task", "create", ...R, "--actor", A, "--title", "Cascade root", "--is-container");
  const mid3 = await ok("task", "create", ...R, "--actor", A, "--title", "Cascade middle", "--parent", root3.id);
  const leaf3 = await ok("task", "create", ...R, "--actor", A, "--title", "Cascade leaf", "--parent", mid3.id);
  await completeTask(leaf3.id);
  await completeTask(mid3.id);
  expect(await show(root3.id)).toMatchObject({ status: "review" });
  const root3Submission = (await show(root3.id)).activity.filter((entry: any) => entry.kind === "task_review").at(-1);
  await ok("task", "review", ...taskArgs(root3.id), "--actor", B, "--submission", String(root3Submission.id), "--decision", "approve", "--message", "Approved");
  expect(await show(root3.id)).toMatchObject({ status: "complete" });
  // 7. Reopen the leaf: the complete middle and root return to open, owner cleared.
  await ok("task", "status", ...taskArgs(leaf3.id), "--actor", A, "--status", "open", "--message", "Reopening for rework");
  expect(await show(leaf3.id)).toMatchObject({ status: "open" });
  expect(await show(mid3.id)).toMatchObject({ status: "open", owner: null });
  const root3Reopened = await show(root3.id);
  expect(root3Reopened).toMatchObject({ status: "in_progress", owner: null });
  expect(root3Reopened.activity.some((entry: any) => entry.kind === "task_reopened_by_child" && entry.message.includes(leaf3.id))).toBe(true);
  // 8. Reopen a child of a parent in review: the parent returns to in progress.
  await completeTask(leaf3.id);
  await ok("task", "claim", ...taskArgs(mid3.id), "--actor", A);
  await ok("task", "status", ...taskArgs(mid3.id), "--actor", A, "--status", "review", "--message", reviewMessage);
  expect(await show(mid3.id)).toMatchObject({ status: "review" });
  await ok("task", "status", ...taskArgs(leaf3.id), "--actor", A, "--status", "open", "--message", "Reopening again");
  expect(await show(mid3.id)).toMatchObject({ status: "in_progress" });

  // 9. Adding a child to a complete parent reopens it first.
  const lateChild = await ok("task", "create", ...R, "--actor", A, "--title", "Late child", "--parent", container.id);
  expect(lateChild).toMatchObject({ parent_id: container.id });
  expect(await show(container.id)).toMatchObject({ status: "in_progress", review_ready: false });

  // 9b. Adding a child to a complete parent reopens its ancestors too: a
  // complete grandparent must not keep hiding open work underneath it.
  const ancRoot = await ok("task", "create", ...R, "--actor", A, "--title", "Ancestor root", "--is-container");
  const ancMid = await ok("task", "create", ...R, "--actor", A, "--title", "Ancestor middle", "--parent", ancRoot.id);
  const ancLeaf = await ok("task", "create", ...R, "--actor", A, "--title", "Ancestor leaf", "--parent", ancMid.id);
  await completeTask(ancLeaf.id);
  await completeTask(ancMid.id);
  const ancRootSubmission = (await show(ancRoot.id)).activity.filter((entry: any) => entry.kind === "task_review").at(-1);
  await ok("task", "review", ...taskArgs(ancRoot.id), "--actor", B, "--submission", String(ancRootSubmission.id), "--decision", "approve", "--message", "Approved");
  expect(await show(ancRoot.id)).toMatchObject({ status: "complete" });
  const ancLate = await ok("task", "create", ...R, "--actor", A, "--title", "Ancestor late child", "--parent", ancMid.id);
  expect(await show(ancMid.id)).toMatchObject({ status: "open" });
  const ancRootReopened = await show(ancRoot.id);
  expect(ancRootReopened).toMatchObject({ status: "in_progress", owner: null });
  expect(ancRootReopened.activity.some((entry: any) => entry.kind === "task_reopened_by_child" && entry.message.includes(ancLate.id))).toBe(true);

  // 9c. Moving a child under a complete parent reopens its ancestors too.
  const mvRoot = await ok("task", "create", ...R, "--actor", A, "--title", "Move ancestor root", "--is-container");
  const mvMid = await ok("task", "create", ...R, "--actor", A, "--title", "Move ancestor middle", "--parent", mvRoot.id);
  const mvLeaf = await ok("task", "create", ...R, "--actor", A, "--title", "Move ancestor leaf", "--parent", mvMid.id);
  await completeTask(mvLeaf.id);
  await completeTask(mvMid.id);
  const mvRootSubmission = (await show(mvRoot.id)).activity.filter((entry: any) => entry.kind === "task_review").at(-1);
  await ok("task", "review", ...taskArgs(mvRoot.id), "--actor", B, "--submission", String(mvRootSubmission.id), "--decision", "approve", "--message", "Approved");
  expect(await show(mvRoot.id)).toMatchObject({ status: "complete" });
  const mvOrphan = await ok("task", "create", ...R, "--actor", A, "--title", "Move ancestor orphan");
  await ok("task", "claim", ...taskArgs(mvOrphan.id), "--actor", A);
  const mvMoved = await ok("task", "move", ...taskArgs(mvOrphan.id), "--actor", A, "--parent", mvMid.id);
  expect(mvMoved).toMatchObject({ parent_id: mvMid.id, status: "in_progress", owner: A });
  expect(await show(mvMid.id)).toMatchObject({ status: "open" });
  expect(await show(mvRoot.id)).toMatchObject({ status: "in_progress", owner: null });

  // 9d. Approval re-checks the children: a child archived after submission
  // blocks approval, so a parent with a non-complete child cannot be marked
  // complete. Restoring the child lets the same submission be approved.
  const apprParent = await ok("task", "create", ...R, "--actor", A, "--title", "Approval parent");
  const apprChild = await ok("task", "create", ...R, "--actor", A, "--title", "Approval child", "--parent", apprParent.id);
  await completeTask(apprChild.id);
  await ok("task", "claim", ...taskArgs(apprParent.id), "--actor", A);
  await ok("task", "status", ...taskArgs(apprParent.id), "--actor", A, "--status", "review", "--message", reviewMessage);
  const apprSubmission = String((await show(apprParent.id)).activity.at(-1).id);
  await ok("task", "archive", ...taskArgs(apprChild.id), "--actor", A);
  const apprBlock = await fails("task", "review", ...taskArgs(apprParent.id), "--actor", B, "--submission", apprSubmission, "--decision", "approve", "--message", "Reviewed");
  expect(apprBlock.code).toBe("invalid_request");
  expect(apprBlock.message).toContain(apprChild.id);
  expect(await show(apprParent.id)).toMatchObject({ status: "review" });
  await ok("task", "restore", ...taskArgs(apprChild.id), "--actor", A);
  await ok("task", "review", ...taskArgs(apprParent.id), "--actor", B, "--submission", apprSubmission, "--decision", "approve", "--message", "Reviewed");
  expect(await show(apprParent.id)).toMatchObject({ status: "complete" });

  // 9e. Blocking affects only that ticket: a blocked parent does not block
  // its children, and a blocked child does not block its parent.
  const blkParent = await ok("task", "create", ...R, "--actor", A, "--title", "Blocking parent");
  const blkChild = await ok("task", "create", ...R, "--actor", A, "--title", "Blocking parent child", "--parent", blkParent.id);
  await ok("task", "claim", ...taskArgs(blkParent.id), "--actor", A);
  await ok("task", "status", ...taskArgs(blkParent.id), "--actor", A, "--status", "blocked", "--message", "Blocked: waiting on an answer; next: chase tomorrow");
  expect(await show(blkParent.id)).toMatchObject({ status: "blocked", owner: null });
  await completeTask(blkChild.id);
  expect(await show(blkChild.id)).toMatchObject({ status: "complete" });
  expect(await show(blkParent.id)).toMatchObject({ status: "blocked" });
  await ok("task", "unblock", ...taskArgs(blkParent.id), "--actor", A, "--message", "Unblocked: answer received");
  expect(await show(blkParent.id)).toMatchObject({ status: "open" });
  await completeTask(blkParent.id);
  expect(await show(blkParent.id)).toMatchObject({ status: "complete" });
  const blkParent2 = await ok("task", "create", ...R, "--actor", A, "--title", "Blocked child parent");
  const blkChild2 = await ok("task", "create", ...R, "--actor", A, "--title", "Blocked child two", "--parent", blkParent2.id);
  await ok("task", "claim", ...taskArgs(blkChild2.id), "--actor", A);
  await ok("task", "status", ...taskArgs(blkChild2.id), "--actor", A, "--status", "blocked", "--message", "Blocked: waiting on a part; next: order it");
  expect(await show(blkChild2.id)).toMatchObject({ status: "blocked", owner: null });
  expect(await show(blkParent2.id)).toMatchObject({ status: "open" });
  await ok("task", "claim", ...taskArgs(blkParent2.id), "--actor", A);
  const blkChildBlock = await fails("task", "status", ...taskArgs(blkParent2.id), "--actor", A, "--status", "review", "--message", reviewMessage);
  expect(blkChildBlock.code).toBe("invalid_request");
  expect(blkChildBlock.message).toContain(blkChild2.id);
  await ok("task", "unblock", ...taskArgs(blkChild2.id), "--actor", A, "--message", "Unblocked: part arrived");
  await completeTask(blkChild2.id);
  await ok("task", "status", ...taskArgs(blkParent2.id), "--actor", A, "--status", "review", "--message", reviewMessage);
  const blkParent2Submission = String((await show(blkParent2.id)).activity.at(-1).id);
  await ok("task", "review", ...taskArgs(blkParent2.id), "--actor", B, "--submission", blkParent2Submission, "--decision", "approve", "--message", "Reviewed");
  expect(await show(blkParent2.id)).toMatchObject({ status: "complete" });

  // 10. Archiving a parent archives its subtree; it fails with an in-progress descendant.
  const archParent = await ok("task", "create", ...R, "--actor", A, "--title", "Archive parent");
  const archChild = await ok("task", "create", ...R, "--actor", A, "--title", "Archive child", "--parent", archParent.id);
  const archGrand = await ok("task", "create", ...R, "--actor", A, "--title", "Archive grandchild", "--parent", archChild.id);
  await ok("task", "claim", ...taskArgs(archGrand.id), "--actor", A);
  const archiveBlock = await fails("task", "archive", ...taskArgs(archParent.id), "--actor", A);
  expect(archiveBlock.code).toBe("invalid_request");
  expect(archiveBlock.message).toContain(archGrand.id);
  // archGrand is already claimed by agent-a; finish it without re-claiming.
  await ok("task", "status", ...taskArgs(archGrand.id), "--actor", A, "--status", "review", "--message", reviewMessage);
  const archSubmission = String((await show(archGrand.id)).activity.at(-1).id);
  await ok("task", "review", ...taskArgs(archGrand.id), "--actor", B, "--submission", archSubmission, "--decision", "approve", "--message", "Reviewed");
  expect(await ok("task", "archive", ...taskArgs(archParent.id), "--actor", A)).toMatchObject({ archived: 1 });
  expect((await show(archChild.id)).archived).toBe(1);
  expect((await show(archGrand.id)).archived).toBe(1);
  // A plain list hides archived tasks locally; on hosted Lounge a content
  // holder still sees them, so only the archived list is asserted here.
  expect((await ok("task", "list", ...R, "--archived")).tasks.map((row: any) => row.id)).toContain(archParent.id);
  await ok("task", "restore", ...taskArgs(archParent.id), "--actor", A);
  expect((await show(archParent.id)).archived).toBe(0);
  expect((await show(archChild.id)).archived).toBe(0);
  expect((await ok("task", "list", ...R)).tasks.map((row: any) => row.id)).toContain(archParent.id);

  // 11. Deleting a parent with children is rejected; delete the children first.
  const delParent = await ok("task", "create", ...R, "--actor", A, "--title", "Delete parent");
  const delChild = await ok("task", "create", ...R, "--actor", A, "--title", "Delete child", "--parent", delParent.id);
  const deleteBlock = await fails("task", "delete", ...taskArgs(delParent.id), "--actor", A);
  expect(deleteBlock.code).toBe("invalid_request");
  expect(deleteBlock.message).toContain(delChild.id);
  expect(await ok("task", "delete", ...taskArgs(delChild.id), "--actor", A)).toMatchObject({ deleted: true });
  expect(await ok("task", "delete", ...taskArgs(delParent.id), "--actor", A)).toMatchObject({ deleted: true });

  // 12. Moving a subtree keeps statuses and owners; depths and paths update.
  const moveRoot = await ok("task", "create", ...R, "--actor", A, "--title", "Move root");
  const moveMid = await ok("task", "create", ...R, "--actor", A, "--title", "Move middle", "--parent", moveRoot.id);
  const moveLeaf = await ok("task", "create", ...R, "--actor", A, "--title", "Move leaf", "--parent", moveMid.id);
  await ok("task", "claim", ...taskArgs(moveMid.id), "--actor", A);
  const newParent = await ok("task", "create", ...R, "--actor", A, "--title", "New parent");
  const moved = await ok("task", "move", ...taskArgs(moveMid.id), "--actor", A, "--parent", newParent.id);
  expect(moved).toMatchObject({ parent_id: newParent.id, depth: 1, status: "in_progress", owner: A });
  expect(await show(moveLeaf.id)).toMatchObject({ depth: 2, path: ["New parent", "Move middle", "Move leaf"] });
  const movedRoot = await ok("task", "move", ...taskArgs(newParent.id), "--actor", A, "--parent", moveRoot.id);
  expect(movedRoot).toMatchObject({ parent_id: moveRoot.id, depth: 1 });
  expect(await show(moveLeaf.id)).toMatchObject({ depth: 3 });

  // 13. List roots only, list children of a parent, filter by query.
  const roots = (await ok("task", "list", ...R, "--parent", "root", "--limit", "100")).tasks;
  expect(roots.length).toBeGreaterThan(0);
  expect(roots.every((row: any) => row.parent_id === null)).toBe(true);
  const kids = (await ok("task", "list", ...R, "--parent", newParent.id, "--limit", "100")).tasks;
  expect(kids.map((row: any) => row.id)).toContain(moveMid.id);
  const zebra = await ok("task", "create", ...R, "--actor", A, "--title", "Zebra descendant", "--parent", moveMid.id);
  const queried = (await ok("task", "list", ...R, "--query", "zebra", "--limit", "100")).tasks;
  expect(queried.map((row: any) => row.id)).toContain(zebra.id);
  expect(queried.map((row: any) => row.id)).toContain(moveMid.id);
  const zebraRow = queried.find((row: any) => row.id === zebra.id);
  expect(zebraRow.path).toContain("Move middle");

  // Projects stay flat: a child defaults to its parent's project when given.
  // (Project creation is hosted-only; skip on the local store.)
  const projectAttempt = await cli("project", "create", ...R, "--name", "Nested project", "--actor", A);
  if (projectAttempt.exit === 0) {
    const project = projectAttempt.data;
    const projParent = await ok("task", "create", ...R, "--actor", A, "--title", "Project parent");
    await ok("task", "move", ...taskArgs(projParent.id), "--actor", A, "--project", project.project);
    const projChild = await ok("task", "create", ...R, "--actor", A, "--title", "Project child", "--parent", projParent.id);
    expect(projChild).toMatchObject({ project_id: project.project });
    const filtered = (await ok("task", "list", ...R, "--project", project.project, "--limit", "100")).tasks;
    expect(filtered.map((row: any) => row.id)).toContain(projParent.id);
    expect(filtered.map((row: any) => row.id)).toContain(projChild.id);
  }

  return { room };
}
