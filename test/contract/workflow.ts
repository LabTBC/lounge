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
    await ok("room", "create", "--room", room, "--name", room, "--goal", "Ship a change", "--context", "Use worktrees");
    await ok("room", "join", "--room", room, "--actor", "agent-a");
  }
  expect((await cli("room", "create", "--room", build, "--name", "Duplicate", "--goal", "Try again")).data.code).toBe("conflict");
  expect((await ok("room", "list")).map(x => x.id)).toContain(build);
  await ok("room", "update", "--room", build, "--context", "Use a separate worktree", "--goal", "Ship safely");
  await ok("room", "join", "--room", build, "--actor", "agent-a", "--name", "Agent A");
  await ok("room", "join", "--room", build, "--actor", "agent-b");
  const info = await ok("room", "show", "--room", build);
  expect(info).toMatchObject({
    goal: "Ship safely", context: "Use a separate worktree",
    members: [{ actor: "agent-a", name: "Agent A" }, { actor: "agent-b", name: "agent-b" }],
  });
  expect(info.recent_activity.filter(x => x.kind === "room_joined").map(x => x.actor)).toEqual(["agent-a", "agent-b"]);

  const task = await ok("task", "create", "--room", build, "--actor", "agent-a", "--title", "Fix tests", "--description", "Run the suite");
  expect(task).toMatchObject({ status: "open", owner: null, description: "Run the suite" });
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
  await ok("task", "status", ...args, "--actor", winner, "--status", "blocked", "--message", "Waiting for input");
  const released = await ok("task", "release", ...args, "--actor", winner, "--message", "Uncommitted work in /tmp/work");
  expect(released).toMatchObject({ status: "blocked", owner: null });
  await ok("room", "leave", "--room", build, "--actor", winner);
  await ok("task", "claim", ...args, "--actor", other);
  await ok("task", "status", ...args, "--actor", other, "--status", "complete");
  expect((await cli("task", "claim", ...args, "--actor", other)).data.code).toBe("conflict");
  await ok("room", "log", "--room", build, "--actor", other, "--message", "Ready for review");
  await ok("room", "update", "--room", review, "--status", "closed");
  expect((await ok("room", "list")).map(x => x.id)).not.toContain(review);
  expect((await ok("room", "list", "--all")).map(x => x.id)).toContain(review);
  expect((await cli("room", "join", "--room", review, "--actor", "agent-b")).data.code).toBe("conflict");
  expect(await ok("task", "list", "--room", review)).toEqual([]);

  const saved = await ok("task", "show", ...args);
  expect(saved).toMatchObject({ status: "complete", owner: null, room_context: roomContext });
  expect(saved.activity.map(x => x.kind)).toEqual([
    "task_created", "task_claimed", "task_note", "task_blocked", "task_released", "task_claimed", "task_complete",
  ]);
  expect(saved.activity[4].message).toBe("Uncommitted work in /tmp/work");
  const journal = await ok("room", "journal", "--room", build);
  expect(journal.filter(x => x.task === task.id)).toEqual(saved.activity);
  expect(journal.filter(x => x.kind === "room_left")).toHaveLength(1);
  expect(journal.at(-1).message).toBe("Ready for review");
  const kb = ["--room", build, "--actor", other];
  const entry = await ok("knowledge", "save", ...kb, "--title", "Release plan", "--keywords", "architecture, distribución",
    "--body", "Use a staging environment");
  const matches = await ok("knowledge", "search", ...kb, "--query", "DISTRIBUCION staging");
  expect(matches).toMatchObject({ entries: [{ id: entry.id, title: "Release plan" }], more: false });
  expect(matches.entries[0]).not.toHaveProperty("body");
  expect(await ok("knowledge", "read", ...kb, "--entry", entry.id)).toEqual(entry);
  expect((await cli("knowledge", "search", "--room", build, "--actor", winner)).data.code).toBe("membership_required");
  expect((await cli("knowledge", "read", "--room", review, "--actor", "agent-a", "--entry", entry.id)).data.code).toBe("not_found");
  const updated = await ok("knowledge", "save", ...kb, "--entry", entry.id, "--title", "Release plan", "--keywords", "deployment",
    "--body", "Use a canary environment");
  expect((await ok("knowledge", "search", ...kb, "--query", "staging")).entries).toEqual([]);
  expect((await ok("room", "journal", "--room", build)).at(-1)).toMatchObject({ kind: "knowledge_saved", actor: other, message: "Release plan" });
  return { args, saved, kb, entry: updated };
}
