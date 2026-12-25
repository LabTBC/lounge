import { expect, test } from "bun:test";
import { LoungeError, normalizeTaskTags, validate } from "../../packages/protocol";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { hash } from "../../apps/cloudflare/auth";
import { execute as executeHosted, memberRoomBoard, type D1 } from "../../apps/cloudflare/store";
import { createWorker } from "../../apps/cloudflare/worker";
import { openStore } from "../../apps/local/src/store";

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

function createD1Fixture(throughTags = true) {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const migrations = ["0001_demo.sql", "0002_workflow.sql", "0003_auth.sql", "0004_room_access.sql",
    "0005_web_sessions.sql", "0006_room_activity_attribution.sql", "0007_room_projects.sql", "0008_room_roles.sql",
    "0009_public_self_join.sql", "0010_room_handles.sql", "0011_room_knowledge.sql", "0013_room_brief.sql",
    "0014_task_parent.sql", "0015_task_claim_timestamps.sql", "0016_google_oauth.sql", "0017_room_invite_links.sql", "0018_account_linking.sql"];
  for (const migration of migrations) db.exec(readFileSync(join("apps/cloudflare/migrations", migration), "utf8"));
  if (throughTags) {
    db.exec(readFileSync(join("apps/cloudflare/migrations", "0019_task_tags.sql"), "utf8"));
    db.exec(readFileSync(join("apps/cloudflare/migrations", "0020_account_usernames.sql"), "utf8"));
    db.exec(readFileSync(join("apps/cloudflare/migrations", "0022_targeted_invites.sql"), "utf8"));
    db.exec(readFileSync(join("apps/cloudflare/migrations", "0023_sent_invitations.sql"), "utf8"));
    db.exec(readFileSync(join("apps/cloudflare/migrations", "0024_same_email_merge.sql"), "utf8"));
  }
  function prepare(sql: string) {
    return {
      bind(...args: (string | number | null)[]) {
        const statement = db.query(sql);
        return {
          bind: prepare(sql).bind,
          first: async () => statement.get(...args) as Record<string, unknown> | null,
          all: async () => ({ results: statement.all(...args) as Record<string, unknown>[], meta: { changes: 0 } }),
        };
      },
      first: async () => db.query(sql).get() as Record<string, unknown> | null,
      all: async () => ({ results: db.query(sql).all() as Record<string, unknown>[], meta: { changes: 0 } }),
    };
  }
  const d1 = { prepare, batch: async (statements: Array<ReturnType<typeof prepare>>) => Promise.all(statements.map(statement => statement.all())) } as unknown as D1;
  return { db, d1 };
}

const roomArgs = (room: string) => ({ room, name: room, goal: "Test task tags together", "product-requirement": "Verify task tags behavior",
  "expected-output": "Passing behavioral tests", background: "Task tags contract", "out-of-scope": "none", "done-looks-like": "Tags behave consistently" });

test("local store preserves omitted tags, clears explicit tags, isolates trees and rooms, and audits exact changes", () => {
  const home = mkdtempSync("/tmp/lounge-tag-store-");
  const store = openStore(join(home, "store.sqlite"));
  const call = (method: string, args: Record<string, unknown>) => store.execute(method, args) as any;
  try {
    call("room_create", roomArgs("tags-a"));
    call("room_create", roomArgs("tags-b"));
    for (const room of ["tags-a", "tags-b"]) call("room_join", { room, actor: "author" });
    call("room_join", { room: "tags-a", actor: "other" });
    const parent = call("task_create", { room: "tags-a", actor: "author", title: "Parent", tags: "Release, API" });
    const child = call("task_create", { room: "tags-a", actor: "author", title: "Child", parent: parent.id, tags: "UI" });
    const otherRoom = call("task_create", { room: "tags-b", actor: "author", title: "Other", tags: "api" });
    expect(parent.tags).toEqual(["api", "release"]);
    expect(child.tags).toEqual(["ui"]);

    const before = call("room_journal", { room: "tags-a" }).entries.length;
    expect(() => call("task_update", { room: "tags-a", task: parent.id, actor: "other", tags: "release,api" })).toThrow("Only the author");
    expect(call("room_journal", { room: "tags-a" }).entries).toHaveLength(before);
    expect(call("task_update", { room: "tags-a", task: parent.id, actor: "author", tags: "release,api" }).tags).toEqual(["api", "release"]);
    expect(call("room_journal", { room: "tags-a" }).entries).toHaveLength(before);

    expect(call("task_update", { room: "tags-a", task: parent.id, actor: "author", title: "Renamed" }).tags).toEqual(["api", "release"]);
    expect(call("task_update", { room: "tags-a", task: parent.id, actor: "author", tags: "" }).tags).toEqual([]);
    const events = call("room_journal", { room: "tags-a" }).entries.slice(before);
    expect(events.map((event: { kind: string }) => event.kind)).toEqual(["task_updated", "task_tags_changed"]);
    expect(call("task_show", { room: "tags-a", task: child.id }).tags).toEqual(["ui"]);

    const claimed = call("task_claim", { room: "tags-a", task: child.id, actor: "author" });
    expect(claimed.tags).toEqual(["ui"]);
    const blocked = call("task_status", { room: "tags-a", task: child.id, actor: "author", status: "blocked", message: "waiting" });
    expect(blocked.tags).toEqual(["ui"]);
    const unblocked = call("task_unblock", { room: "tags-a", task: child.id, actor: "author", message: "ready" });
    expect(unblocked.tags).toEqual(["ui"]);
    const archived = call("task_archive", { room: "tags-a", task: parent.id, actor: "author" });
    expect(archived.tags).toEqual([]);
    expect(call("task_list", { room: "tags-a", tag: "UI" }).tasks).toEqual([]);
    expect(call("task_list", { room: "tags-a", tag: "ui", archived: true }).tasks.map((task: any) => task.id)).toEqual([child.id]);
    expect(call("task_restore", { room: "tags-a", task: parent.id, actor: "author" }).tags).toEqual([]);

    expect(call("task_list", { room: "tags-a", tag: "UI", parent: parent.id, depth: "1" }).tasks.map((task: any) => task.id)).toEqual([child.id]);
    expect(call("task_list", { room: "tags-a", parent: "root", limit: "1", offset: "0" }).tasks.map((task: any) => task.id)).toEqual([parent.id]);
    expect(call("task_list", { room: "tags-b", tag: "API" }).tasks.map((task: any) => task.id)).toEqual([otherRoom.id]);
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("hosted store enforces auth before tag no-ops and returns tags from mutations and canonical filters", async () => {
  const { db, d1 } = createD1Fixture();
  const author = { accountId: "201", login: "author", actor: "account:github:201:api" };
  const other = { accountId: "202", login: "other", actor: "account:github:202:api" };
  const call = (method: string, args: Record<string, unknown>) => executeHosted(d1, method, args,
    args.actor === other.actor ? other : author);
  try {
    db.query("INSERT INTO room_access (room, github_id, role, github_login) VALUES ('demo', '201', 'member', 'author'), ('demo', '202', 'member', 'other')").run();
    db.query("INSERT INTO members (room, actor) VALUES ('demo', ?), ('demo', ?)").run(author.actor, other.actor);
    const task = await call("task_create", { room: "demo", actor: author.actor, title: "Hosted tagged", tags: "Beta,alpha" }) as any;
    expect(task.tags).toEqual(["alpha", "beta"]);
    expect((await call("task_claim", { room: "demo", task: task.id, actor: author.actor }) as any).tags).toEqual(["alpha", "beta"]);
    const before = (db.query("SELECT COUNT(*) AS n FROM activity WHERE room = 'demo'").get() as { n: number }).n;
    await expect(call("task_update", { room: "demo", task: task.id, actor: other.actor, tags: "alpha,beta" })).rejects.toThrow("Task cannot be edited");
    expect((db.query("SELECT COUNT(*) AS n FROM activity WHERE room = 'demo'").get() as { n: number }).n).toBe(before);
    expect((await call("task_update", { room: "demo", task: task.id, actor: author.actor, tags: "beta,alpha" }) as any).tags).toEqual(["alpha", "beta"]);
    expect((db.query("SELECT COUNT(*) AS n FROM activity WHERE room = 'demo'").get() as { n: number }).n).toBe(before);
    expect((await call("task_list", { room: "demo", tag: " ALPHA " }) as any).tasks.map((listed: any) => listed.id)).toEqual([task.id]);
    expect((await call("task_update", { room: "demo", task: task.id, actor: author.actor, tags: "" }) as any).tags).toEqual([]);
    expect((db.query("SELECT kind FROM activity WHERE task = ? ORDER BY id").all(task.id) as Array<{ kind: string }>).filter(event => event.kind === "task_tags_changed")).toHaveLength(1);
    expect((await call("task_list", { room: "demo", tag: " ALPHA " }) as any).tasks).toEqual([]);
  } finally {
    db.close();
  }
});

test("migration 0019 adds task tags without changing existing hosted tasks", () => {
  const { db } = createD1Fixture(false);
  try {
    db.exec("INSERT INTO members (room, actor) VALUES ('demo', 'author'); INSERT INTO tasks (id, room, title, description) VALUES ('legacy', 'demo', 'Legacy', '')");
    db.exec(readFileSync(join("apps/cloudflare/migrations", "0019_task_tags.sql"), "utf8"));
    expect(db.query("SELECT title FROM tasks WHERE id = 'legacy'").get()).toEqual({ title: "Legacy" });
    db.exec("INSERT INTO task_tags (room, task, tag) VALUES ('demo', 'legacy', 'api'); DELETE FROM tasks WHERE id = 'legacy'");
    expect(db.query("SELECT COUNT(*) AS n FROM task_tags WHERE task = 'legacy'").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});

test("board owner chips retain agent and member identity alongside canonical usernames", async () => {
  const { db, d1 } = createD1Fixture();
  try {
    db.query("INSERT INTO accounts (id, login, username, created_at) VALUES ('101', 'owner', 'humanowner', unixepoch())").run();
    db.query("INSERT INTO account_identities (provider, subject, account_id, linked_at) VALUES ('github', '101', '101', unixepoch())").run();
    db.query("INSERT INTO room_access (room, github_id, role, github_login) VALUES ('demo', '101', 'owner', 'owner')").run();
    const actor = "github:101:dots";
    db.query("INSERT INTO members (room, actor, name) VALUES ('demo', ?, 'Dots')").run(actor);
    const account = { accountId: "101", login: "agent-login", actor };
    expect(db.query("SELECT a.username FROM account_identities i JOIN accounts a ON a.id = i.account_id WHERE i.provider = 'github' AND i.subject = '101'").get()).toEqual({ username: "humanowner" });
    const task = await executeHosted(d1, "task_create", { room: "demo", actor, title: "Agent-owned" }, account) as any;
    await executeHosted(d1, "task_claim", { room: "demo", task: task.id, actor }, account);
    const board = await memberRoomBoard(d1, "101", "demo", null);
    expect(board?.tasks.find(item => item.id === task.id)?.owner_name).toBe("agent-login · Dots (@humanowner)");
  } finally {
    db.close();
  }
});

test("web task edit, clear, filter, actions, and tree links retain full board context", async () => {
  const { db, d1 } = createD1Fixture();
  const worker = createWorker(async () => { throw new Error("Unexpected upstream request"); });
  const token = "a".repeat(64);
  const env = { DB: d1, LOUNGE_TOKEN: "legacy-demo", GITHUB_CLIENT_ID: "test", GITHUB_CLIENT_SECRET: "secret", MCP_OAUTH_ORIGIN: "https://lounge.example" };
  try {
    db.query("INSERT INTO accounts (id, login, created_at) VALUES ('101', 'owner', unixepoch()); INSERT INTO account_identities (provider, subject, account_id, linked_at) VALUES ('github', '101', '101', unixepoch())").run();
    db.query("INSERT INTO room_access (room, github_id, role, github_login) VALUES ('demo', '101', 'owner', 'owner')").run();
    db.query("INSERT INTO members (room, actor) VALUES ('demo', ?)").run("github:101:web");
    db.query("INSERT INTO web_sessions (token_hash, github_id, github_login, expires_at) VALUES (?, '101', 'owner', ?)").run(await hash(token), Math.floor(Date.now() / 1000) + 600);
    const actor = "github:101:web";
    const parent = await executeHosted(d1, "task_create", { room: "demo", actor, title: "Parent", tags: "API" }, { accountId: "101", login: "owner", actor }, undefined, "web") as any;
    const child = await executeHosted(d1, "task_create", { room: "demo", actor, title: "Child", parent: parent.id, tags: "UI" }, { accountId: "101", login: "owner", actor }, undefined, "web") as any;
    await executeHosted(d1, "task_create", { room: "demo", actor, title: "Unrelated", tags: "api" }, { accountId: "101", login: "owner", actor }, undefined, "web");
    const context = `from=board&project=all&q=Parent&status=open&owner=${encodeURIComponent(actor)}&tag=api&expand=${parent.id}&expand=${child.id}`;
    const headers = { Cookie: `__Host-lounge-session=${token}` };
    const detailPath = `/rooms/demo/tasks/${parent.id}?${context}`;
    const detail = await (await worker.fetch(new Request(`https://lounge.example${detailPath}`, { headers }), env)).text();
    expect(detail).toContain("task-tag\">api</span>");
    expect(detail).toContain(`action="/rooms/demo/tasks/${parent.id}?from=board&#38;project=all&#38;q=Parent`);
    expect(detail).toContain(`href="/rooms/demo/tasks/${child.id}?from=board&#38;project=all&#38;q=Parent`);
    expect(detail).toContain(`href="/rooms/demo/board?project=all&#38;q=Parent&#38;status=open`);
    expect(detail).not.toContain("ignored=");

    const edit = await worker.fetch(new Request(`https://lounge.example${detailPath}&ignored=drop-me`, {
      method: "POST", headers: { ...headers, Origin: "https://lounge.example", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ action: "edit_task", title: "Parent edited", description: "Updated", tags: "" }),
    }), env);
    if (edit.status !== 303) throw new Error(`Edit failed ${edit.status}: ${await edit.text()}`);
    expect(edit.status).toBe(303);
    expect(edit.headers.get("Location")).toBe(detailPath);
    expect(db.query("SELECT tag FROM task_tags WHERE task = ?").all(parent.id)).toEqual([]);

    const board = await (await worker.fetch(new Request(`https://lounge.example/rooms/demo/board?tag=UI`, { headers }), env)).text();
    expect(board).toContain("Child");
    expect(board).toContain("Parent edited");
    expect(board).not.toContain(">Unrelated</a>");
  } finally {
    db.close();
  }
});
