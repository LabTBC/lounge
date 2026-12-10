import { verifyNestedTickets } from "./nested-tickets";
import { verifyWorkflow } from "./workflow";
import { mkdtempSync, rmSync } from "node:fs";
import { expect, test } from "bun:test";

const url = process.env.LOUNGE_TEST_CLOUDFLARE_URL;
const token = process.env.LOUNGE_TEST_CLOUDFLARE_TOKEN;
const binary = process.env.LOUNGE_TEST_BINARY;
const command = binary ? [binary] : [process.execPath, "run", "apps/local/src/cli.ts"];

test.skipIf(!url || !token)("Cloudflare CLI and MCP share one D1 task claim and journal", async () => {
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
    async function rpc(method: string, params: object = {}, id?: number) {
      const res = await fetch(new URL("/mcp", url), {
        method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
      });
      if (id === undefined) {
        expect(res.status).toBe(202);
        return;
      }
      const reply = await res.json();
      expect(reply.id).toBe(id);
      expect(reply.error).toBeUndefined();
      return reply.result;
    }
    let callId = 2;
    async function tool(name: string, args: object) {
      const result = await rpc("tools/call", { name, arguments: args }, ++callId);
      return { failed: result.isError === true, data: JSON.parse(result.content[0].text) };
    }

    expect((await fetch(new URL("/mcp", url), { method: "POST" })).status).toBe(401);
    expect((await fetch(new URL("/mcp", url), { method: "POST", headers: { ...headers, Origin: "https://example.com" } })).status).toBe(403);
    expect(await ok("status")).toMatchObject({ backend: "cloudflare-d1" });
    expect((await cli("remote", "add", "unsafe", "http://example.com")).data.code).toBe("invalid_request");
    expect((await cli("remote", "add", "test", url!)).data.name).toBe("test");
    expect(await ok("remote", "list")).toEqual([{ name: "test", origin: new URL(url!).origin }]);
    expect(await ok("--profile", "test", "status")).toMatchObject({ backend: "cloudflare-d1" });
    expect((await cli("--profile", "local", "status")).data.code).toBe("server_unavailable");
    expect((await cli("--profile", "test", "serve")).data.code).toBe("invalid_request");
    expect((await cli("--profile", "test", "stop")).data.code).toBe("invalid_request");
    expect((await ok("room", "list")).rooms).toContainEqual(expect.objectContaining({ id: "demo" }));
    const init = await rpc("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "integration-test", version: "1" },
    }, 1);
    expect(init.protocolVersion).toBe("2025-11-25");
    await rpc("notifications/initialized");
    expect((await rpc("tools/list", {}, 2)).tools.map(x => x.name)).toContain("task_claim");

    const room = `smoke-${crypto.randomUUID().slice(0, 8)}`;
    await ok("room", "create", "--room", room, "--name", "Integration smoke test", "--goal", "Validate CLI and MCP together", "--product-requirement", "Build the change together in one room", "--expected-output", "A reviewed pull request merged to main", "--background", "The team needs one shared place", "--out-of-scope", "none", "--done-looks-like", "The change is merged and the room agrees");
    const cliActor = "cli-test";
    const mcpActor = "mcp-test";
    await ok("room", "join", "--room", room, "--actor", cliActor);
    expect((await tool("room_join", { room, actor: mcpActor })).failed).toBe(false);
    const { id: task } = await ok("task", "create", "--room", room, "--actor", cliActor, "--title", "Validate the D1 claim");
    const [cliClaim, mcpClaim] = await Promise.all([
      cli("task", "claim", "--room", room, "--task", task, "--actor", cliActor),
      tool("task_claim", { room, task, actor: mcpActor }),
    ]);
    expect(Number(cliClaim.exit === 0) + Number(!mcpClaim.failed)).toBe(1);
    const loser = cliClaim.exit === 0 ? mcpClaim : cliClaim;
    expect(loser.data.code).toBe("conflict");
    const owner = cliClaim.exit === 0 ? cliActor : mcpActor;
    expect((await ok("task", "list", "--room", room)).tasks.find(x => x.id === task)).toMatchObject({ status: "in_progress", owner });

    const message = "Both clients see this note";
    expect((await tool("task_log", { room, task, actor: mcpActor, message })).failed).toBe(false);
    const entries = (await ok("room", "journal", "--room", room)).entries.filter(x => x.task === task);
    expect(entries.map(x => x.kind)).toEqual(["task_created", "task_claimed", "task_note"]);
    expect(entries.map(x => x.source)).toEqual(["api", owner === cliActor ? "api" : "mcp", "mcp"]);
    expect(entries[1].actor).toBe(owner);
    // List tools must return records, not raw arrays: Gemini CLI JSON-parses the
    // first text block into structuredContent, and the MCP SDK rejects a raw array
    // with "expected record, received array".
    const listed = await tool("task_list", { room });
    expect(listed.failed).toBe(false);
    expect(listed.data).toMatchObject({ tasks: expect.arrayContaining([expect.objectContaining({ id: task })]) });
    const journal = await tool("room_journal", { room });
    expect(journal.failed).toBe(false);
    expect(journal.data).toMatchObject({ entries: expect.arrayContaining([expect.objectContaining({ kind: "task_note" })]) });
    expect(entries[2].message).toBe(message);
    await ok("task", "status", "--room", room, "--task", task, "--actor", owner, "--status", "review", "--message", "Summary: shared workflow verified; validation: contract run");
    await ok("room", "update", "--room", room, "--status", "closed");
    const { args } = await verifyWorkflow((...args) => cli("--profile", "test", ...args));
    await verifyNestedTickets((...args) => cli("--profile", "test", ...args));
    await ok("room", "update", "--room", args[1], "--status", "closed");
    await ok("remote", "remove", "test");
    expect((await cli("--profile", "test", "status")).data.code).toBe("not_found");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
