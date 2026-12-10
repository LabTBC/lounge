import { mkdtempSync, rmSync } from "node:fs";
import { expect, test } from "bun:test";

const url = process.env.LOUNGE_TEST_CLOUDFLARE_URL;
const token = process.env.LOUNGE_TEST_CLOUDFLARE_TOKEN;
const binary = process.env.LOUNGE_TEST_BINARY;
const command = binary ? [binary] : [process.execPath, "run", "apps/local/src/cli.ts"];

test.skipIf(!url || !token)("Hosted rooms, tasks, projects, and knowledge entries resolve by name", async () => {
  const home = mkdtempSync("/tmp/lounge-profile-");
  const env = { ...process.env, LOUNGE_HOME: home, LOUNGE_URL: url!, LOUNGE_TOKEN: token! };
  try {
    async function cli(...args: string[]) {
      const child = Bun.spawn([...command, ...args], { env, stdout: "pipe", stderr: "pipe" });
      const [exit, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      return { exit, data: JSON.parse(exit === 0 ? stdout : stderr) };
    }
    async function ok(...args: string[]) {
      const result = await cli(...args);
      if (result.exit !== 0) throw new Error(`CLI ${args.join(" ")} failed: ${JSON.stringify(result)}`);
      return result.data;
    }
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    };
    let callId = 100;
    async function tool(name: string, args: object) {
      const res = await fetch(new URL("/mcp", url), {
        method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args }, id: ++callId }),
      });
      const reply = await res.json();
      expect(reply.error).toBeUndefined();
      return { failed: reply.result.isError === true, data: JSON.parse(reply.result.content[0].text) };
    }

    const brief = ["--goal", "Validate name lookup on D1", "--product-requirement", "Build the change together in one room",
      "--expected-output", "A reviewed pull request merged to main", "--background", "The team needs one shared place",
      "--out-of-scope", "none", "--done-looks-like", "The change is merged and the room agrees"];
    const room = `names-${crypto.randomUUID().slice(0, 8)}`;
    await ok("room", "create", "--room", room, "--name", "Name lookup hosted", ...brief);
    await ok("room", "join", "--room", "Name lookup hosted", "--actor", "cli-name");
    const task = await ok("task", "create", "--room", "Name lookup hosted", "--actor", "cli-name", "--title", "Move by name");

    // Room by name and task by title through the CLI.
    expect(await ok("room", "show", "--room", "Name lookup hosted")).toMatchObject({ id: room });
    expect(await ok("task", "show", "--room", "NAME LOOKUP HOSTED", "--task", "move BY NAME")).toMatchObject({ id: task.id });

    // The same resolution through the MCP endpoint.
    expect((await tool("room_show", { room: "Name lookup hosted" })).data).toMatchObject({ id: room });
    expect((await tool("task_show", { room, task: "Move by name" })).data).toMatchObject({ id: task.id });

    // Projects resolve by name for moves, listings, archive, and restore.
    const project = await ok("project", "create", "--room", room, "--name", "Launch plan");
    expect(await ok("task", "move", "--room", room, "--task", "Move by name", "--actor", "cli-name", "--project", "Launch plan"))
      .toMatchObject({ room, task: task.id, project: project.project });
    expect(await ok("task", "show", "--room", room, "--task", task.id)).toMatchObject({ project_id: project.project });
    expect((await ok("task", "list", "--room", room, "--project", "launch PLAN")).tasks.map(row => row.id)).toEqual([task.id]);
    expect(await ok("project", "archive", "--room", room, "--project", "Launch plan")).toMatchObject({ project: project.project, status: "archived" });
    expect(await ok("project", "restore", "--room", room, "--project", "Launch plan")).toMatchObject({ project: project.project, status: "active" });

    // Knowledge entries resolve by title for read and delete.
    const entry = await ok("knowledge", "save", "--room", room, "--actor", "cli-name", "--title", "Ops runbook", "--body", "Roll back first");
    expect(await ok("knowledge", "read", "--room", room, "--actor", "cli-name", "--entry", "ops RUNBOOK")).toMatchObject({ id: entry.id, body: "Roll back first" });
    expect(await ok("knowledge", "delete", "--room", room, "--actor", "cli-name", "--entry", "Ops runbook"))
      .toEqual({ room, entry: entry.id, deleted: true });

    // Ambiguous names return the candidate IDs instead of a guess.
    await ok("task", "create", "--room", room, "--actor", "cli-name", "--title", "Move by name");
    const ambiguous = await cli("task", "show", "--room", room, "--task", "Move by name");
    expect(ambiguous.data.code).toBe("conflict");
    expect(ambiguous.data.message).toContain(task.id);

    const twin = `twin-${crypto.randomUUID().slice(0, 8)}`;
    await ok("room", "create", "--room", twin, "--name", "Name lookup hosted", ...brief);
    expect((await cli("room", "show", "--room", "Name lookup hosted")).data.code).toBe("conflict");
    expect((await cli("task", "show", "--room", room, "--task", "Never created")).data.code).toBe("not_found");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
