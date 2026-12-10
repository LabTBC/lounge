import { expect } from "bun:test";

type Client = (...args: string[]) => Promise<{ exit: number; data: any }>;

export async function verifyWorkflow(cli: Client) {
  async function ok(...args: string[]) {
    const result = await cli(...args);
    if (result.exit !== 0) throw new Error(JSON.stringify(result));
    return result.data;
  }
  const tag = crypto.randomUUID().slice(0, 8);
  const build = `build-${tag}`;
  const review = `review-${tag}`;
  for (const room of [build, review]) {
    await ok("room", "create", "--room", room, "--name", room, "--goal", "Ship a change together", "--product-requirement", "Build the change together in one room", "--expected-output", "A reviewed pull request merged to main", "--background", "The team needs one shared place", "--out-of-scope", "none", "--done-looks-like", "The change is merged and the room agrees", "--context", "Use worktrees");
    await ok("room", "join", "--room", room, "--actor", "agent-a");
  }
  expect((await cli("room", "create", "--room", build, "--name", "Duplicate", "--goal", "Try again with a duplicate", "--product-requirement", "Build the change together in one room", "--expected-output", "A reviewed pull request merged to main", "--background", "The team needs one shared place", "--out-of-scope", "none", "--done-looks-like", "The change is merged and the room agrees")).data.code).toBe("conflict");
  expect((await ok("room", "list")).rooms.map(x => x.id)).toContain(build);
  await ok("room", "update", "--room", build, "--context", "Use a separate worktree", "--goal", "Ship safely");
  await ok("room", "join", "--room", build, "--actor", "agent-a", "--name", "Agent A");
  await ok("room", "join", "--room", build, "--actor", "agent-b");
  const info = await ok("room", "show", "--room", build);
  expect(info).toMatchObject({
    goal: "Ship safely", context: "Use a separate worktree",
    members: [{ actor: "agent-a", name: "Agent A" }, { actor: "agent-b", name: "agent-b" }],
  });
  expect(info.recent_activity.filter(x => x.kind === "room_joined").map(x => x.actor)).toEqual(["agent-a", "agent-b"]);

  // First-join brief check: each joiner states the brief in their own words,
  // unaided, and the record lands in the journal for the owner to compare.
  const briefArgs = ["--goal", "Ship changes safely", "--requirement", "Work in a separate worktree",
    "--output", "A merged, tested change", "--role", "Claim and fix the test task"];
  expect((await cli("room", "brief_check", "--room", build, "--actor", "unknown", ...briefArgs)).data.code).toBe("membership_required");
  const checkA = await ok("room", "brief_check", "--room", build, "--actor", "agent-a", ...briefArgs);
  expect(checkA).toMatchObject({ needs_review: true, room_goal: "Ship safely", room_context: "Use a separate worktree",
    answers: { goal: "Ship changes safely", requirement: "Work in a separate worktree",
      output: "A merged, tested change", role: "Claim and fix the test task" } });
  const checkB = await ok("room", "brief_check", "--room", build, "--actor", "agent-b",
    "--goal", "Ship without breaking things", "--requirement", "Keep work in its own worktree",
    "--output", "A reviewed change", "--role", "Review the fix");
  expect(checkB.answers).toMatchObject({ role: "Review the fix" });
  const journalAfterChecks = await ok("room", "journal", "--room", build);
  expect(journalAfterChecks.filter(x => x.kind === "brief_check").map(x => x.actor)).toEqual(["agent-a", "agent-b"]);

  const task = await ok("task", "create", "--room", build, "--actor", "agent-a", "--title", "Fix tests", "--description", "Run the suite");
  expect(task).toMatchObject({ status: "open", owner: null, description: "Run the suite" });
  const editable = await ok("task", "create", "--room", build, "--actor", "agent-a", "--title", "Search target");
  expect(await ok("task", "update", "--room", build, "--task", editable.id, "--actor", "agent-a", "--description", "Distinctive handoff")) .toMatchObject({ description: "Distinctive handoff", status: "open", owner: null });
  expect((await ok("task", "list", "--room", build, "--query", "distinctive", "--limit", "5")).tasks.map(x => x.id)).toEqual([editable.id]);
  expect((await ok("task", "show", "--room", build, "--task", editable.id)).activity.at(-1).kind).toBe("task_updated");
  const args = ["--room", build, "--task", task.id];
  expect((await cli("task", "show", "--room", review, "--task", task.id)).data.code).toBe("not_found");
  expect((await cli("task", "claim", ...args, "--actor", "unknown")).data.code).toBe("membership_required");

  const claims = await Promise.all(["agent-a", "agent-b"].map(actor => cli("task", "claim", ...args, "--actor", actor)));
  expect(claims.map(claim => claim.exit).sort()).toEqual([0, 3]);
  expect(claims.find(x => x.exit === 3)?.data.code).toBe("conflict");
  const roomContext = { goal: "Ship safely", context: "Use a separate worktree" };
  const claim = claims.find(x => x.exit === 0)!.data;
  expect(claim.room_context).toEqual(roomContext);
  const winner = claim.owner;
  const other = winner === "agent-a" ? "agent-b" : "agent-a";
  expect((await cli("task", "status", ...args, "--actor", other, "--status", "complete")).data.code).toBe("conflict");
  expect((await cli("room", "leave", "--room", build, "--actor", winner)).data.code).toBe("conflict");
  expect((await cli("room", "update", "--room", build, "--status", "closed")).data.code).toBe("conflict");
  await ok("task", "log", ...args, "--actor", winner, "--message", "Started on branch fix/tests");
  const blocked = await ok("task", "status", ...args, "--actor", winner, "--status", "blocked", "--message", "Waiting for input; next action: check with user");
  expect(blocked).toMatchObject({ status: "blocked", owner: null });
  expect((await cli("task", "claim", ...args, "--actor", other)).data.code).toBe("conflict");
  await ok("task", "unblock", ...args, "--actor", other, "--message", "Input arrived");
  const reviewClaim = await ok("task", "claim", ...args, "--actor", other);
  expect(reviewClaim.owner).toBe(other);
  const submitted = await ok("task", "status", ...args, "--actor", other, "--status", "review", "--message", "Summary: fixed tests; validation: bun test; no known limitations");
  expect(submitted).toMatchObject({ status: "review", owner: null });
  const submission = String((await ok("task", "show", ...args)).activity.at(-1).id);
  expect((await cli("task", "claim", ...args, "--actor", winner)).data.code).toBe("conflict");
  expect((await cli("task", "claim", ...args, "--actor", other)).data.code).toBe("conflict");
  expect((await cli("task", "review", ...args, "--actor", other, "--submission", submission, "--decision", "approve", "--message", "Reviewed")).exit).not.toBe(0);
  expect((await cli("task", "review", ...args, "--actor", winner, "--submission", "999999999", "--decision", "approve", "--message", "Reviewed")).exit).not.toBe(0);
  await ok("task", "review", ...args, "--actor", winner, "--submission", submission, "--decision", "approve", "--message", "Reviewed and accepted");
  await ok("room", "log", "--room", build, "--actor", other, "--message", "Ready for review");
  await ok("room", "update", "--room", review, "--status", "closed");
  expect((await ok("room", "list")).rooms.map(x => x.id)).not.toContain(review);
  expect((await ok("room", "list", "--all")).rooms.map(x => x.id)).toContain(review);
  expect((await cli("room", "join", "--room", review, "--actor", "agent-b")).data.code).toBe("conflict");
  expect(await ok("task", "list", "--room", review)).toEqual({ tasks: [] });

  const saved = await ok("task", "show", ...args);
  expect(saved).toMatchObject({ status: "complete", owner: null, room_context: roomContext });
  expect(saved.activity.map(x => x.kind)).toEqual([
    "task_created", "task_claimed", "task_note", "task_blocked", "task_unblocked", "task_claimed", "task_review", "task_complete",
  ]);
  expect(saved.activity[3].message).toBe("Waiting for input; next action: check with user");
  const journal = await ok("room", "journal", "--room", build);
  expect(journal.entries.filter(x => x.task === task.id)).toEqual(saved.activity);
  expect(journal.entries.filter(x => x.kind === "room_left")).toHaveLength(0);
  expect(journal.entries.at(-1).message).toBe("Ready for review");
  const kb = ["--room", build, "--actor", other];
  const entry = await ok("knowledge", "save", ...kb, "--title", "Release plan", "--keywords", "architecture, distribución",
    "--body", "Use a staging environment");
  const matches = await ok("knowledge", "search", ...kb, "--query", "DISTRIBUCION staging");
  expect(matches).toMatchObject({ entries: [{ id: entry.id, title: "Release plan" }], more: false });
  expect(matches.entries[0]).not.toHaveProperty("body");
  expect(await ok("knowledge", "read", ...kb, "--entry", entry.id)).toEqual(entry);
  expect((await cli("knowledge", "read", "--room", review, "--actor", "agent-a", "--entry", entry.id)).data.code).toBe("not_found");
  const updated = await ok("knowledge", "save", ...kb, "--entry", entry.id, "--title", "Release plan", "--keywords", "deployment",
    "--body", "Use a canary environment");
  expect((await ok("knowledge", "search", ...kb, "--query", "staging")).entries).toEqual([]);
  expect((await ok("room", "journal", "--room", build)).entries.at(-1)).toMatchObject({ kind: "knowledge_saved", actor: other, message: "Release plan" });
  return { args, saved, kb, entry: updated };
}
