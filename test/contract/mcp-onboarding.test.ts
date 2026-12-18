import { expect, test } from "bun:test";

test("local stdio MCP gives first-run guidance without a hosted account", async () => {
  const binary = process.env.LOUNGE_TEST_BINARY;
  const command = binary ? [binary] : [process.execPath, "run", "apps/local/src/cli.ts"];
  const request = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" },
  });
  const child = Bun.spawn([...command, "mcp", "--actor", "onboarding-test"], {
    stdin: new Blob([request, "\n"]), stdout: "pipe", stderr: "inherit",
  });
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(code).toBe(0);
  const reply = JSON.parse(stdout);
  expect(reply).toMatchObject({ id: 1, result: { protocolVersion: "2025-11-25" } });
  expect(reply.result.instructions).toContain("Join only when the user asks");
  expect(reply.result.instructions).toContain("one useful next step");
  expect(reply.result.instructions).not.toContain("room_invitations");
});
