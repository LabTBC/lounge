import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Readable } from "node:stream";

import { createInterface } from "node:readline";

const executable = process.env.LOUNGE_TEST_BINARY;
const command = executable ? [executable] : [process.execPath, "run", "src/cli.ts"];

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

test("separate CLI processes discover rooms, claim concurrently, hand off and persist work", async () => {
  await withInstance(async ({ cli, ok, start, stop }) => {
    expect((await cli("status")).data.code).toBe("server_unavailable");
    await start();
    expect((await cli("serve")).data.code).toBe("server_exists");
    for (const room of ["build", "review"]) {
      await ok("room", "create", "--room", room, "--name", room, "--goal", "Ship a change", "--context", "Use worktrees");
      await ok("room", "join", "--room", room, "--actor", "agent-a");
    }
    expect((await ok("room", "list")).map(x => x.id)).toEqual(["build", "review"]);
    expect((await ok("room", "show", "--room", "build")).context).toBe("Use worktrees");
    await ok("room", "join", "--room", "build", "--actor", "agent-b");
    const task = await ok("task", "create", "--room", "build", "--actor", "agent-a", "--title", "Fix tests");
    const args = ["--room", "build", "--task", task.id];
    expect((await cli("task", "show", "--room", "review", "--task", task.id)).data.code).toBe("not_found");
    expect((await cli("task", "claim", ...args, "--actor", "unknown")).data.code).toBe("membership_required");

    const claims = await Promise.all(["agent-a", "agent-b"].map(actor => cli("task", "claim", ...args, "--actor", actor)));
    expect(claims.map(claim => claim.exit).sort()).toEqual([0, 3]);
    expect(claims.find(x => x.exit === 3)?.data.code).toBe("conflict");
    const winner = claims.find(x => x.exit === 0)!.data.owner;
    const other = winner === "agent-a" ? "agent-b" : "agent-a";
    expect((await cli("task", "status", ...args, "--actor", other, "--status", "complete")).data.code).toBe("conflict");
    await ok("task", "log", ...args, "--actor", winner, "--message", "Started on branch fix/tests");
    await ok("task", "status", ...args, "--actor", winner, "--status", "blocked", "--message", "Waiting for input");
    const released = await ok("task", "release", ...args, "--actor", winner, "--message", "Uncommitted work in /tmp/work");
    expect(released).toMatchObject({ status: "blocked", owner: null });
    await ok("task", "claim", ...args, "--actor", other);
    await ok("task", "status", ...args, "--actor", other, "--status", "complete");
    await ok("room", "log", "--room", "build", "--actor", other, "--message", "Ready for review");
    await ok("room", "update", "--room", "review", "--status", "closed");
    expect((await ok("room", "list")).map(x => x.id)).toEqual(["build"]);
    expect((await ok("room", "list", "--all")).map(x => x.id)).toEqual(["build", "review"]);
    expect(await ok("task", "list", "--room", "review")).toEqual([]);

    await stop();
    await start();
    const saved = await ok("task", "show", ...args);
    expect(saved).toMatchObject({ status: "complete", owner: null });
    expect(saved.activity.map(x => x.kind)).toEqual([
      "task_created", "task_claimed", "task_note", "task_blocked", "task_released", "task_claimed", "task_complete",
    ]);
    const journal = await ok("room", "journal", "--room", "build");
    expect(journal.filter(x => x.task === task.id)).toEqual(saved.activity);
    expect(journal.at(-1).message).toBe("Ready for review");
    await stop();
  });
});

test("MCP subprocess joins and writes to the same instance as the CLI", async () => {
  await withInstance(async ({ env, ok, start, stop }) => {
    await start();
    await ok("room", "create", "--room", "demo", "--name", "Demo", "--goal", "Try MCP");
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
      expect(await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }))
        .toMatchObject({ protocolVersion: "2025-11-25", capabilities: { tools: {} } });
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
      expect((await ok("room", "journal", "--room", "demo")).at(-1).message).toBe("Shared note");
    } finally {
      child.stdin.end();
      await child.exited;
    }
    await stop();
  });
});
