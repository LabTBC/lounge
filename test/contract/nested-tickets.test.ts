import { verifyNestedTickets } from "./nested-tickets";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";

const executable = process.env.LOUNGE_TEST_BINARY;
const command = executable ? [executable] : [process.execPath, "run", "apps/local/src/cli.ts"];

test("nested tickets link parents and children in the local store", async () => {
  const directory = mkdtempSync("/tmp/lounge-test-");
  const env = { ...process.env, LOUNGE_HOME: directory };
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    async function cli(...args: string[]) {
      const child = Bun.spawn([...command, ...args], { env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      return { exit, data: JSON.parse(exit === 0 ? stdout : stderr) };
    }
    server = Bun.spawn([...command, "serve"], { env, stdout: "ignore", stderr: "pipe" });
    for (let i = 0; i < 60; i++) {
      if ((await cli("status")).exit === 0) break;
      if (server.exitCode !== null) throw new Error(await new Response(server.stderr).text());
      await Bun.sleep(25);
    }
    await verifyNestedTickets(cli);
    await cli("stop");
    expect(await server.exited).toBe(0);
  } finally {
    if (server && server.exitCode === null) server.kill();
    await server?.exited;
    rmSync(directory, { recursive: true, force: true });
  }
}, 60000);
