import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { openStore } from "../../apps/local/src/store";

test("stale claims can be taken over, while live claims cannot", () => {
  const home = mkdtempSync("/tmp/lounge-stale-claim-");
  const path = join(home, "lounge.sqlite");
  const store = openStore(path);
  try {
    const call = (method: string, args: Record<string, unknown>) => store.execute(method, args);
    call("room_create", {
      room: "stale-claims", name: "Stale claims", goal: "Coordinate stale claims",
      "product-requirement": "Take over abandoned work safely", "expected-output": "A tested takeover path",
      background: "Agents can disappear", "out-of-scope": "none", "done-looks-like": "The stale claim is handed off",
    });
    call("room_join", { room: "stale-claims", actor: "agent-a" });
    call("room_join", { room: "stale-claims", actor: "agent-b" });
    const task = call("task_create", { room: "stale-claims", actor: "agent-a", title: "Abandoned work" }) as { id: string };
    call("task_claim", { room: "stale-claims", task: task.id, actor: "agent-a" });
    expect(() => call("task_takeover", { room: "stale-claims", task: task.id, actor: "agent-b", message: "branch: fix/stale; worktree: isolated; PR: none; plan: continue tests" })).toThrow("Task claim is still active");

    const db = new Database(path);
    db.query("UPDATE tasks SET claimed_at = ?, last_activity_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z", task.id);
    db.close();
    const takeover = call("task_takeover", {
      room: "stale-claims", task: task.id, actor: "agent-b",
      message: "branch: fix/stale; worktree: isolated; PR: none; plan: continue tests",
    }) as { owner: string; status: string; last_activity_at: string };
    expect(takeover).toMatchObject({ owner: "agent-b", status: "in_progress" });
    expect(Date.parse(takeover.last_activity_at)).toBeGreaterThan(Date.parse("2020-01-01T00:00:00.000Z"));
    expect((call("task_show", { room: "stale-claims", task: task.id }) as { activity: Array<{ kind: string; message: string }> }).activity.at(-1)).toMatchObject({
      kind: "task_taken_over", message: "branch: fix/stale; worktree: isolated; PR: none; plan: continue tests",
    });
    expect(() => call("task_takeover", { room: "stale-claims", task: task.id, actor: "agent-a", message: "branch: fix/other; worktree: isolated; PR: none; plan: retry" })).toThrow("Task claim is still active");
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
