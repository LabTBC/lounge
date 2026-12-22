import { expect, test } from "bun:test";
import { LoungeError, normalizeTaskTags, validate } from "../../packages/protocol";
import { mkdtempSync, rmSync } from "node:fs";

const command = [process.execPath, "run", "apps/local/src/cli.ts"];

test("task tag parsing canonicalizes case, whitespace, ordering, and duplicates", () => {
  expect(normalizeTaskTags("  Beta,alpha,beta  ", false)).toEqual(["alpha", "beta"]);
  const args = validate("task_list", { room: "demo", tag: "  Beta " });
  expect(args.tag).toBe("beta");
});

test("task tag parser enforces non-empty and bounded input", () => {
  expect(() => normalizeTaskTags("", false)).toThrow(LoungeError);
  expect(() => normalizeTaskTags(Array.from({ length: 21 }, (_, i) => `tag-${i}`).join(","), false)).toThrow(LoungeError);
  expect(() => validate("task_list", { room: "demo", tag: "alpha,beta" })).toThrow(LoungeError);
});

test("local task mutations return canonical tags and authorize no-op edits", async () => {
  const home = mkdtempSync("/tmp/lounge-tags-");
  const env = { ...process.env, LOUNGE_HOME: home };
  async function cli(...args: string[]) {
    const child = Bun.spawn([...command, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exit, data: JSON.parse(exit === 0 ? stdout : stderr) };
  }
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    server = Bun.spawn([...command, "serve"], { env, stdout: "ignore", stderr: "pipe" });
    for (let i = 0; i < 60; i++) {
      if ((await cli("status")).exit === 0) break;
      await Bun.sleep(25);
    }
    const room = `tags-${crypto.randomUUID().slice(0, 8)}`;
    const create = await cli("room", "create", "--room", room, "--name", "Tags", "--goal", "Validate task tags together", "--product-requirement", "Exercise task tag behavior", "--expected-output", "All tag tests pass", "--background", "The room needs canonical tags", "--out-of-scope", "none", "--done-looks-like", "Tags are sorted and authorized");
    expect(create.exit).toBe(0);
    await cli("room", "join", "--room", room, "--actor", "author");
    const task = await cli("task", "create", "--room", room, "--actor", "author", "--title", "Tagged", "--tags", "Bug, ux");
    expect(task.data.tags).toEqual(["bug", "ux"]);
    const noOp = await cli("task", "update", "--room", room, "--task", task.data.id, "--actor", "author", "--tags", "UX, bug");
    expect(noOp.exit).toBe(0);
    expect(noOp.data.tags).toEqual(["bug", "ux"]);
    await cli("room", "join", "--room", room, "--actor", "other");
    const unauthorized = await cli("task", "update", "--room", room, "--task", task.data.id, "--actor", "other", "--tags", "Bug, ux");
    expect(unauthorized.exit).not.toBe(0);
    expect(unauthorized.data.code).toBe("conflict");
    const claimed = await cli("task", "claim", "--room", room, "--task", task.data.id, "--actor", "author");
    expect(claimed.data.tags).toEqual(["bug", "ux"]);
    const updated = await cli("task", "update", "--room", room, "--task", task.data.id, "--actor", "author", "--tags", "api");
    expect(updated.data.tags).toEqual(["api"]);
    const listed = await cli("task", "list", "--room", room, "--tag", "API");
    expect(listed.data.tasks[0].tags).toEqual(["api"]);
    await cli("stop");
    await server.exited;
  } finally {
    if (server && server.exitCode === null) server.kill();
    await server?.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
