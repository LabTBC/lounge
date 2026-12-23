export type TaskStatus = "open" | "in_progress" | "blocked" | "review" | "complete";

export type RollupTask = {
  id: string;
  parent_id: string | null;
  status: TaskStatus;
  is_container: number | boolean;
  archived: number | boolean;
};

export type ChildCounts = Record<TaskStatus | "archived" | "total", number>;

export type TaskRollup = {
  effectiveStatus: TaskStatus;
  workflowStatus: TaskStatus;
  derived: boolean;
  childCounts: ChildCounts;
  /** The final whole-container submission can be made only at this point. */
  childrenComplete: boolean;
};

/** Public status fields shared by task listings, task detail and the board.
 * The workflow status is retained for review authorization. A derived review
 * lane alone does not mean a final container submission exists.
 */
export function taskRollupFields(rollup: TaskRollup) {
  return {
    status: rollup.effectiveStatus,
    effective_status: rollup.effectiveStatus,
    workflow_status: rollup.workflowStatus,
    derived: rollup.derived,
    child_counts: rollup.childCounts,
    review_ready: rollup.workflowStatus === "review" && (!rollup.derived || rollup.childrenComplete),
  };
}

function emptyCounts(): ChildCounts {
  return { open: 0, in_progress: 0, blocked: 0, review: 0, complete: 0, archived: 0, total: 0 };
}

function containerStatus(counts: ChildCounts, workflowStatus: TaskStatus): TaskStatus {
  if (!counts.total) return "open";
  // A container reopened after a whole-container submission has already
  // started work, even if all its children have been reopened to Open.
  if (counts.open === counts.total) return ["in_progress", "review", "complete"].includes(workflowStatus) ? "in_progress" : "open";
  if (counts.in_progress > 0 || counts.open > 0) return "in_progress";
  // The existing nested-ticket contract requires archived children to be
  // restored or removed before the parent can be submitted or approved.
  if (counts.blocked > 0 || counts.archived > 0) return "blocked";
  return counts.complete === counts.total && workflowStatus === "complete" ? "complete" : "review";
}

/** Compute every task once, from leaves to roots. Non-container parents keep
 * their own workflow state; only their child counts use the derived states.
 * No recursion or stored depth limit is needed. Archived children count as
 * a separate category and retain the existing final-review guard.
 */
export function rollupTasks(tasks: readonly RollupTask[]): Map<string, TaskRollup> {
  const nodes = new Map(tasks.map(task => [task.id, task]));
  const pending = new Map(tasks.map(task => [task.id, 0]));
  const counts = new Map(tasks.map(task => [task.id, emptyCounts()]));
  for (const task of tasks) {
    if (task.parent_id && nodes.has(task.parent_id)) {
      pending.set(task.parent_id, pending.get(task.parent_id)! + 1);
    }
  }
  const ready = tasks.filter(task => pending.get(task.id) === 0);
  const results = new Map<string, TaskRollup>();
  for (let index = 0; index < ready.length; index++) {
    const task = ready[index];
    const childCounts = counts.get(task.id)!;
    const derived = Boolean(task.is_container);
    const effectiveStatus = derived ? containerStatus(childCounts, task.status) : task.status;
    results.set(task.id, {
      derived, effectiveStatus, workflowStatus: task.status, childCounts,
      childrenComplete: childCounts.total > 0 && childCounts.complete === childCounts.total,
    });
    const parent = task.parent_id ? nodes.get(task.parent_id) : undefined;
    if (!parent) continue;
    const parentCounts = counts.get(parent.id)!;
    parentCounts.total++;
    parentCounts[task.archived ? "archived" : effectiveStatus]++;
    const remaining = pending.get(parent.id)! - 1;
    pending.set(parent.id, remaining);
    if (remaining === 0) ready.push(parent);
  }
  // A cycle indicates corrupt persisted data. Never report affected tasks as
  // complete/reviewable on incomplete information.
  if (results.size !== nodes.size) throw new Error("Task tree contains a cycle");
  return results;
}
