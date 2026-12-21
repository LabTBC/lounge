import { expect, test } from "bun:test";
import { rollupTasks, type RollupTask, type TaskStatus } from "../../packages/protocol/container-rollup";

function container(children: TaskStatus[], parentStatus: TaskStatus = "open") {
  const root: RollupTask = { id: "parent", parent_id: null, status: parentStatus, is_container: true, archived: false };
  const tasks = children.map((status, index): RollupTask => ({
    id: String(index), parent_id: root.id, status, is_container: false, archived: false,
  }));
  return rollupTasks([root, ...tasks]).get(root.id)!;
}

test("container status follows all of the agreed mixed-state examples", () => {
  const examples: [TaskStatus[], TaskStatus][] = [
    [["open", "open", "open", "open", "open"], "open"],
    [["in_progress", "in_progress", "in_progress", "in_progress", "review"], "in_progress"],
    [["in_progress", "in_progress", "in_progress", "review", "review"], "in_progress"],
    [["complete", "open", "open", "open", "open"], "in_progress"],
    [["complete", "complete", "complete", "complete", "review"], "review"],
    [["complete", "complete", "complete", "complete", "blocked"], "blocked"],
    [["open", "blocked"], "in_progress"],
    [["review", "blocked"], "blocked"],
    [["review", "review"], "review"],
    [[], "open"],
  ];
  for (const [children, status] of examples) expect(container(children).effectiveStatus).toBe(status);
  expect(container(["in_progress", "in_progress", "in_progress", "review", "review"]).childCounts)
    .toEqual({ open: 0, in_progress: 3, blocked: 0, review: 2, complete: 0, archived: 0, total: 5 });
});

test("review lane visibility is distinct from eligibility for the final approval", () => {
  expect(container(["complete", "review"])).toMatchObject({ effectiveStatus: "review", childrenComplete: false });
  expect(container(["complete", "complete"])).toMatchObject({ effectiveStatus: "review", childrenComplete: true, workflowStatus: "open" });
  expect(container(["complete", "complete"], "review")).toMatchObject({ effectiveStatus: "review", childrenComplete: true });
  expect(container(["complete", "complete"], "complete").effectiveStatus).toBe("complete");
  expect(container(["complete", "open"], "complete").effectiveStatus).toBe("in_progress");
});

test("nested containers roll up recursively without claiming non-container parents", () => {
  const root: RollupTask = { id: "root", parent_id: null, status: "open", is_container: true, archived: false };
  const child: RollupTask = { ...root, id: "child", parent_id: "root" };
  const leaf: RollupTask = { ...root, id: "leaf", parent_id: "child", is_container: false, status: "in_progress" };
  let results = rollupTasks([root, child, leaf]);
  expect(results.get("child")?.effectiveStatus).toBe("in_progress");
  expect(results.get("root")?.effectiveStatus).toBe("in_progress");
  results = rollupTasks([root, { ...child, is_container: false }, leaf]);
  expect(results.get("child")).toMatchObject({ derived: false, effectiveStatus: "open" });
  expect(results.get("root")?.effectiveStatus).toBe("open");
  results = rollupTasks([root, child, { ...leaf, status: "complete" }]);
  expect(results.get("child")).toMatchObject({ effectiveStatus: "review", childrenComplete: true });
  expect(results.get("root")).toMatchObject({ effectiveStatus: "review", childrenComplete: false });
  results = rollupTasks([root, { ...child, status: "complete" }, { ...leaf, status: "complete" }]);
  expect(results.get("root")).toMatchObject({ effectiveStatus: "review", childrenComplete: true });
});

test("archived children remain final-review blockers and moving/deleting children recomputes both parents", () => {
  const first: RollupTask = { id: "first", parent_id: null, status: "open", is_container: true, archived: false };
  const second: RollupTask = { ...first, id: "second" };
  const child: RollupTask = { id: "child", parent_id: "first", status: "complete", is_container: false, archived: true };
  expect(rollupTasks([first, second, child]).get("first")).toMatchObject({ effectiveStatus: "blocked", childrenComplete: false, childCounts: { archived: 1 } });
  const moved = rollupTasks([first, second, { ...child, archived: false, parent_id: "second" }]);
  expect(moved.get("first")?.effectiveStatus).toBe("open");
  expect(moved.get("second")).toMatchObject({ effectiveStatus: "review", childrenComplete: true });
  expect(rollupTasks([first, second]).get("second")?.effectiveStatus).toBe("open");
});

test("deep trees are iterative and corrupt cycles fail closed", () => {
  const tasks = Array.from({ length: 2000 }, (_, index): RollupTask => ({
    id: String(index), parent_id: index ? String(index - 1) : null,
    status: index === 1999 ? "in_progress" : "open", is_container: index < 1999, archived: false,
  }));
  expect(rollupTasks(tasks).get("0")?.effectiveStatus).toBe("in_progress");
  expect(() => rollupTasks([{ ...tasks[0], parent_id: "1" }, tasks[1]])).toThrow("cycle");
});
