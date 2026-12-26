import assert from "node:assert/strict";

type Participant = { token: string; session: string };
const room = "board-rollup-fixture";

// Real Worker/D1 + authenticated MCP participants + browser routes. This
// fixture has its own room and never touches the hosted Lounge instance.
export async function verifyBoardRollup(origin: string, a: Participant, b: Participant, captureDir?: string) {
  let rpcId = 0;
  async function tool(participant: Participant, name: string, args: Record<string, unknown>, fails = false) {
    const response = await fetch(`${origin}/mcp`, { method: "POST", headers: {
      Authorization: `Bearer ${participant.token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: { room, ...args } } }) });
    assert.equal(response.status, 200);
    const reply = await response.json();
    assert.equal(Boolean(reply.result?.isError), fails, `${name}: ${JSON.stringify(reply.result?.content)}`);
    return JSON.parse(reply.result.content[0].text);
  }
  const show = (task: string) => tool(a, "task_show", { task });
  const list = (status?: string) => tool(a, "task_list", { ...(status ? { status } : {}), limit: "100" });
  const create = (title: string, parent?: string, isContainer = false) => tool(a, "task_create", { title, ...(parent ? { parent } : {}), ...(isContainer ? { "is-container": true } : {}) });
  const claim = (agent: Participant, task: string) => tool(agent, "task_claim", { task });
  const submit = (agent: Participant, task: string) => tool(agent, "task_status", { task, status: "review", message: "Summary: fixture validated; validation: local contract" });

  const cookie = (agent: Participant) => `__Host-lounge-session=${agent.session}`;
  const web = (path: string, agent = a, form?: Record<string, string>) => fetch(origin + path, {
    method: form ? "POST" : "GET", headers: { Cookie: cookie(agent), ...(form ? { Origin: origin } : {}) },
    body: form ? new URLSearchParams(form) : undefined, redirect: "manual",
  });
  const reviewsPath = `/rooms/${room}/reviews`;
  const boardPath = `/rooms/${room}/board`;
  async function html(path: string, viewer = a) {
    const result = await web(path, viewer);
    assert.equal(result.status, 200, path);
    return result.text();
  }
  const queue = (viewer = a) => html(reviewsPath, viewer);
  const taskPath = (id: string) => `/rooms/${room}/tasks/${id}?from=review`;
  async function decide(id: string, reviewer: Participant, action: "approve" | "changes" = "approve") {
    const detail = await html(taskPath(id), reviewer);
    const submission = /name="submission" value="(\d+)"/.exec(detail)?.[1];
    assert.ok(submission, `Expected independent review form for ${id}`);
    const result = await web(taskPath(id), reviewer, { action, submission, message: "Fixture review decision" });
    assert.equal(result.status, 303);
    assert.equal(result.headers.get("Location"), reviewsPath);
  }
  const rowInQueue = (markup: string, id: string) => markup.includes(`data-review-task="${id}"`);
  function lane(markup: string, status: string) {
    const result = new RegExp(`<section class="board-column ${status}"[^>]*>([\\s\\S]*?)</section>`).exec(markup)?.[1];
    assert.ok(result, `Board lane ${status}`);
    return result;
  }
  function cardInLane(markup: string, id: string, status: string) {
    assert.ok(lane(markup, status).includes(`data-task="${id}"`), `${id} must appear in ${status}`);
    assert.equal([...markup.matchAll(new RegExp(`data-task="${id}"`, "g"))].length, 1);
  }

  await tool(a, "room_join", {});
  await tool(b, "room_join", {});
  const grand = await create("Username portfolio", undefined, true);
  const parent = await create("One Lounge username", grand.id, true);
  const children = [];
  for (const title of ["Identity proof", "Username claim", "Account settings", "Username display", "Migration verification"]) children.push(await create(title, parent.id));
  const focus = `${boardPath}?expand=${grand.id}`;
  async function snapshot(parentStatus: string, childStatuses: string[], name?: string) {
    const board = await html(focus);
    cardInLane(board, parent.id, parentStatus);
    const grandStatus = parentStatus === "complete" ? "review" : parentStatus;
    cardInLane(board, grand.id, grandStatus);
    assert.equal((await show(grand.id)).owner, null);
    const detail = await show(parent.id);
    assert.equal(detail.status, parentStatus);
    assert.equal(detail.derived, true);
    assert.equal(detail.owner, null);
    const counts = Object.fromEntries(["open", "in_progress", "review", "blocked", "complete"].map(status => [status, childStatuses.filter(value => value === status).length]));
    for (const [status, count] of Object.entries(counts)) assert.equal(detail.child_counts[status], count);
    for (const [i, status] of childStatuses.entries()) cardInLane(board, children[i].id, status);
    const filtered = await list(parentStatus);
    assert.ok(filtered.tasks.some((row: any) => row.id === parent.id && row.derived && row.status === parentStatus));
    for (const status of new Set(childStatuses)) {
      const rows = (await list(status)).tasks;
      for (const [i, expected] of childStatuses.entries()) if (expected === status) assert.ok(rows.some((row: any) => row.id === children[i].id && row.status === status));
    }
    if (name) {
      console.log(`Board fixture ${name}: parent ${parentStatus}; children ${JSON.stringify(counts)}; grandparent ${(await show(grand.id)).status}`);
      if (captureDir) await Bun.write(`${captureDir}/${name}.html`, board);
    }
    return board;
  }

  await snapshot("open", ["open", "open", "open", "open", "open"]);
  await Promise.all([claim(a, children[0].id), claim(b, children[1].id)]);
  assert.notEqual((await show(children[0].id)).owner, (await show(children[1].id)).owner);
  const started = await snapshot("in_progress", ["in_progress", "in_progress", "open", "open", "open"], "work-started");
  assert.match(started, /rollup-agent-a · mcp/);
  assert.match(started, /rollup-agent-b · mcp/);
  await submit(a, children[0].id);
  const waitingQueue = await queue(b);
  assert.ok(rowInQueue(waitingQueue, children[0].id));
  assert.match(waitingQueue, /Submitted by rollup-agent-a · mcp/);
  assert.ok(!rowInQueue(await queue(b), parent.id));
  await snapshot("in_progress", ["review", "in_progress", "open", "open", "open"], "child-in-review");
  await decide(children[0].id, b);
  await snapshot("in_progress", ["complete", "in_progress", "open", "open", "open"]);
  await submit(b, children[1].id);
  await decide(children[1].id, a, "changes");
  assert.equal((await show(children[1].id)).status, "open");
  assert.equal((await show(parent.id)).status, "in_progress");
  await claim(b, children[1].id);
  await submit(b, children[1].id);
  await decide(children[1].id, a);
  for (const child of children.slice(2, 4)) {
    await claim(a, child.id);
    await submit(a, child.id);
    await decide(child.id, b);
  }
  await claim(b, children[4].id);
  await submit(b, children[4].id);
  await snapshot("review", ["complete", "complete", "complete", "complete", "review"]);
  assert.ok(rowInQueue(await queue(a), children[4].id));
  assert.equal((await show(parent.id)).review_ready, false);
  await decide(children[4].id, a);
  await snapshot("review", ["complete", "complete", "complete", "complete", "complete"], "parent-final-review");
  assert.equal((await show(parent.id)).review_ready, true);
  assert.ok(rowInQueue(await queue(a), parent.id));
  await decide(parent.id, a);
  await snapshot("complete", ["complete", "complete", "complete", "complete", "complete"]);
  await decide(grand.id, b);
  assert.equal((await show(grand.id)).status, "complete");
  await tool(a, "task_status", { task: children[0].id, status: "open", message: "Reopen fixture work" });
  await snapshot("in_progress", ["open", "complete", "complete", "complete", "complete"]);
  const reopened = await show(parent.id);
  assert.ok(reopened.activity.some((event: any) => event.kind === "task_container_status_changed" && event.message.includes(children[0].id)));
  await claim(a, children[0].id);
  await tool(a, "task_status", { task: children[0].id, status: "blocked", message: "Fixture blocked until answer" });
  await snapshot("blocked", ["blocked", "complete", "complete", "complete", "complete"]);
  await tool(b, "task_unblock", { task: children[0].id, message: "Answer received" });
  await tool(a, "task_archive", { task: children[0].id });
  assert.equal((await show(parent.id)).status, "blocked");
  assert.equal((await show(parent.id)).child_counts.archived, 1);
  const denied = await tool(a, "task_review", { task: parent.id, submission: "1", decision: "approve", message: "Cannot approve" }, true);
  assert.ok(denied.message.includes(children[0].id));
  await tool(a, "task_restore", { task: children[0].id });
  await snapshot("in_progress", ["open", "complete", "complete", "complete", "complete"]);

  const boardStarted = performance.now();
  const fullBoard = await html(boardPath);
  const boardMs = Math.round(performance.now() - boardStarted);
  const listStarted = performance.now();
  const fullList = await list();
  const listMs = Math.round(performance.now() - listStarted);
  const n = fullList.tasks.length;
  assert.ok(n >= 67 && n <= 100);
  assert.equal([...fullBoard.matchAll(/data-task="/g)].length, n);
  console.log(`Board roll-up finished: ${n} tickets on local D1; board ${boardMs} ms; MCP task_list ${listMs} ms (limit 100).`);
}
