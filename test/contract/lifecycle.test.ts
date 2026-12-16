import { verifyWorkflow } from "./workflow";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Readable } from "node:stream";

import { createInterface } from "node:readline";

const executable = process.env.LOUNGE_TEST_BINARY;
const command = executable ? [executable] : [process.execPath, "run", "apps/local/src/cli.ts"];

async function withInstance(run: (instance: ReturnType<typeof instanceAt>) => Promise<void>) {
  const directory = mkdtempSync("/tmp/lounge-test-");
  const instance = instanceAt(directory);
  try {
    await run(instance);
  } finally {
    await instance.cleanup();
    rmSync(directory, { recursive: true, force: true });
  }
}

function instanceAt(directory: string) {
  const env = { ...process.env, LOUNGE_HOME: directory };
  let server: ReturnType<typeof startProcess> | undefined;

  function startProcess() {
    return Bun.spawn([...command, "serve"], { env, stdout: "ignore", stderr: "pipe" });
  }

  async function cli(...args: string[]) {
    const child = Bun.spawn([...command, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { exit, data: JSON.parse(exit === 0 ? stdout : stderr) };
  }

  async function ok(...args: string[]) {
    const result = await cli(...args);
    if (result.exit !== 0) throw new Error(JSON.stringify(result));
    return result.data;
  }

  return {
    cli, ok, env,
    async start() {
      server = startProcess();
      for (let i = 0; i < 60; i++) {
        if ((await cli("status")).exit === 0) return;
        if (server.exitCode !== null) {
          throw new Error(await new Response(server.stderr).text());
        }
        await Bun.sleep(25);
      }
      throw new Error("Server did not become ready");
    },
    async stop() {
      await ok("stop");
      expect(await server?.exited).toBe(0);
      server = undefined;
    },
    async cleanup() {
      if (server && server.exitCode === null) server.kill();
      await server?.exited;
    },
  };
}

// Cold GitHub runners can take longer than Bun's five-second default while
// this test starts a server twice and launches several separate CLI processes.
test("separate CLI processes discover rooms, claim concurrently, hand off and persist work", async () => {
  await withInstance(async ({ cli, ok, start, stop }) => {
    expect((await cli("status")).data.code).toBe("server_unavailable");
    await start();
    expect((await cli("serve")).data.code).toBe("server_exists");
    const { args, saved, kb, entry } = await verifyWorkflow(cli);
    await stop();
    await start();
    expect(await ok("task", "show", ...args)).toEqual(saved);
    expect(await ok("knowledge", "read", ...kb, "--entry", entry.id)).toEqual(entry);
    await stop();
  });
}, 30_000);

test("MCP subprocess joins and writes to the same instance as the CLI", async () => {
  await withInstance(async ({ env, ok, start, stop }) => {
    await start();
    await ok("room", "create", "--room", "demo", "--name", "Demo", "--goal", "Try MCP coordination together", "--product-requirement", "Build the change together in one room", "--expected-output", "A reviewed pull request merged to main", "--background", "The team needs one shared place", "--out-of-scope", "none", "--done-looks-like", "The change is merged and the room agrees");
    const child = Bun.spawn([...command, "mcp", "--actor", "mcp-agent"], { env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    try {
      const input = createInterface({ input: Readable.fromWeb(child.stdout) });
      const lines = input[Symbol.asyncIterator]();
      let id = 0;
      const send = (message: object) => {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
        child.stdin.flush();
      };
      const rpc = async (method: string, params?: object) => {
        send({ id: ++id, method, params });
        const response = JSON.parse((await lines.next()).value);
        expect(response.id).toBe(id);
        return response.result;
      };
      const handshake = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
      expect(handshake).toMatchObject({ protocolVersion: "2025-11-25", capabilities: { tools: {} } });
      expect(handshake.instructions).toContain("Choose a participant ID");
      expect(handshake.instructions).toContain("When asked to set up a room");
      expect(handshake.instructions).toContain("Projects are optional");
      send({ method: "notifications/initialized" });
      const { tools } = await rpc("tools/list");
      expect(tools.find(x => x.name === "room_join").inputSchema.required).toEqual(["room"]);
      const invoke = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
      const premature = await invoke("room_log", { room: "demo", message: "hello" });
      expect(premature.isError).toBe(true);
      expect(JSON.parse(premature.content[0].text).code).toBe("membership_required");
      await invoke("room_join", { room: "demo" });
      const entry = await invoke("room_log", { room: "demo", message: "Shared note" });
      expect(JSON.parse(entry.content[0].text)).toMatchObject({ actor: "mcp-agent", message: "Shared note" });
      expect((await ok("room", "journal", "--room", "demo")).entries.at(-1).message).toBe("Shared note");
    } finally {
      child.stdin.end();
      await child.exited;
    }
    await stop();
  });
});

test("members archive, restore, and delete tasks with a durable journal record", async () => {
  await withInstance(async ({ cli, ok, start, stop }) => {
    await start();
    await ok("room", "create", "--room", "arch", "--name", "Archive", "--goal", "Try archiving tasks together", "--product-requirement", "Build the change together in one room", "--expected-output", "A reviewed pull request merged to main", "--background", "The team needs one shared place", "--out-of-scope", "none", "--done-looks-like", "The change is merged and the room agrees");
    await ok("room", "join", "--room", "arch", "--actor", "agent-a");
    const keep = await ok("task", "create", "--room", "arch", "--actor", "agent-a", "--title", "Keep me");
    const task = await ok("task", "create", "--room", "arch", "--actor", "agent-a", "--title", "Archive me");

    expect(await ok("task", "archive", "--room", "arch", "--task", task.id, "--actor", "agent-a")).toMatchObject({ archived: 1 });
    expect((await ok("task", "list", "--room", "arch")).tasks.map(row => row.id)).toEqual([keep.id]);
    expect((await cli("task", "claim", "--room", "arch", "--task", task.id, "--actor", "agent-a")).data.code).toBe("conflict");

    expect(await ok("task", "restore", "--room", "arch", "--task", task.id, "--actor", "agent-a")).toMatchObject({ archived: 0 });
    expect((await ok("task", "list", "--room", "arch")).tasks.map(row => row.id)).toEqual([keep.id, task.id]);

    expect(await ok("task", "delete", "--room", "arch", "--task", task.id, "--actor", "agent-a")).toEqual({ room: "arch", task: task.id, deleted: true });
    expect((await cli("task", "show", "--room", "arch", "--task", task.id)).data.code).toBe("not_found");
    const journal = await ok("room", "journal", "--room", "arch");
    expect(journal.entries.filter(entry => entry.task === null).map(entry => entry.kind)).toContain("task_deleted");

    const entry = await ok("knowledge", "save", "--room", "arch", "--actor", "agent-a", "--title", "Rollback plan", "--body", "Use the previous build");
    expect(await ok("knowledge", "delete", "--room", "arch", "--actor", "agent-a", "--entry", entry.id))
      .toEqual({ room: "arch", entry: entry.id, deleted: true });
    expect((await cli("knowledge", "read", "--room", "arch", "--actor", "agent-a", "--entry", entry.id)).data.code).toBe("not_found");
    expect((await cli("knowledge", "delete", "--room", "arch", "--actor", "agent-a", "--entry", entry.id)).data.code).toBe("not_found");
    expect((await ok("room", "journal", "--room", "arch")).entries.at(-1))
      .toMatchObject({ kind: "knowledge_deleted", actor: "agent-a", message: "Removed knowledge entry Rollback plan" });

    const hostedOnlyCommands = [
      ["room", "invitations"],
      ["room", "mod", "grant", "--room", "arch", "--github", "octocat", "--grants", "content"],
      ["project", "create", "--room", "arch", "--name", "X"],
      ["task", "move", "--room", "arch", "--task", keep.id, "--actor", "agent-a"],
      ["room", "member", "remove", "--room", "arch", "--github", "octocat"],
      ["room", "invite_link_create", "--room", "arch"],
      ["room", "invite_link_list", "--room", "arch"],
      ["room", "invite_link_revoke", "--room", "arch", "--invitation", "00000000-0000-4000-8000-000000000000"],
      ["room", "create", "--room", "sj", "--name", "SJ", "--goal", "No self-join locally", "--self-join"],
    ];
    for (const command of hostedOnlyCommands) {
      const result = await cli(...command);
      expect(result.data.code).toBe("invalid_request");
    }
    await stop();
  });
});

test("rooms, tasks, and knowledge entries resolve by exact name", async () => {
  await withInstance(async ({ cli, ok, start, stop }) => {
    await start();
    await ok("room", "create", "--room", "names", "--name", "Name Lookup", "--goal", "Try name lookup together", "--product-requirement", "Build the change together in one room", "--expected-output", "A reviewed pull request merged to main", "--background", "The team needs one shared place", "--out-of-scope", "none", "--done-looks-like", "The change is merged and the room agrees");
    await ok("room", "join", "--room", "Name Lookup", "--actor", "agent-a");
    const first = await ok("task", "create", "--room", "names", "--actor", "agent-a", "--title", "Ship the change");
    const other = await ok("task", "create", "--room", "names", "--actor", "agent-a", "--title", "Other work");
    const entry = await ok("knowledge", "save", "--room", "names", "--actor", "agent-a", "--title", "Rollback plan", "--body", "Use the previous build");

    // Room by name, task by title, knowledge entry by title.
    expect(await ok("room", "show", "--room", "Name Lookup")).toMatchObject({ id: "names" });
    expect(await ok("task", "show", "--room", "NAME lookup", "--task", "ship THE CHANGE")).toMatchObject({ id: first.id });
    expect(await ok("task", "claim", "--room", "Name Lookup", "--task", "Other work", "--actor", "agent-a")).toMatchObject({ id: other.id, status: "in_progress" });
    expect(await ok("knowledge", "read", "--room", "Name Lookup", "--actor", "agent-a", "--entry", "Rollback PLAN")).toMatchObject({ id: entry.id, body: "Use the previous build" });

    // Saving with an existing title updates that entry.
    expect(await ok("knowledge", "save", "--room", "names", "--actor", "agent-a", "--entry", "Rollback plan", "--title", "Rollback plan", "--body", "Use the previous build, verified"))
      .toMatchObject({ id: entry.id, body: "Use the previous build, verified" });

    // Ambiguous names keep returning the candidate IDs.
    await ok("task", "create", "--room", "names", "--actor", "agent-a", "--title", "Ship the change");
    const ambiguous = await cli("task", "show", "--room", "names", "--task", "Ship the change");
    expect(ambiguous.data.code).toBe("conflict");
    expect(ambiguous.data.message).toContain(first.id);
    await ok("room", "create", "--room", "twin", "--name", "Name Lookup", "--goal", "A twin room for ambiguity", "--product-requirement", "Build the change together in one room", "--expected-output", "A reviewed pull request merged to main", "--background", "The team needs one shared place", "--out-of-scope", "none", "--done-looks-like", "The change is merged and the room agrees");
    expect((await cli("room", "show", "--room", "Name Lookup")).data.code).toBe("conflict");
    expect((await cli("task", "show", "--room", "names", "--task", "Missing title")).data.code).toBe("not_found");

    // room_create still mints its own ID and never resolves by name.
    expect((await cli("room", "create", "--room", "Name Lookup", "--name", "Handle shape", "--goal", "Keep creation strict", "--product-requirement", "Build the change together in one room", "--expected-output", "A reviewed pull request merged to main", "--background", "The team needs one shared place", "--out-of-scope", "none", "--done-looks-like", "The change is merged and the room agrees")).data.code).toBe("invalid_request");
    await stop();
  });
});
