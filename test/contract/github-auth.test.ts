import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { hash } from "../../apps/cloudflare/auth";
import type { InvitationLogEvent, InvitationLogWriter } from "../../apps/cloudflare/observability";
import { createWorker } from "../../apps/cloudflare/worker";

const joinDatesMigration = "0012_room_member_join_dates.sql";

function fixtures(includeJoinDates = true, invitationLog?: InvitationLogWriter) {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of ["0001_demo.sql", "0002_workflow.sql", "0003_auth.sql", "0004_room_access.sql",
    "0005_web_sessions.sql", "0006_room_activity_attribution.sql", "0007_room_projects.sql", "0008_room_roles.sql",
    "0009_public_self_join.sql", "0010_room_handles.sql", "0011_room_knowledge.sql", "0013_room_brief.sql", "0014_task_parent.sql", "0015_task_claim_timestamps.sql", "0016_google_oauth.sql", "0017_room_invite_links.sql", "0018_account_linking.sql", "0019_task_tags.sql", "0020_account_usernames.sql", "0022_targeted_invites.sql", "0023_sent_invitations.sql", "0024_same_email_merge.sql", ...(includeJoinDates ? [joinDatesMigration] : [])]) {
    db.exec(readFileSync(join("apps/cloudflare/migrations", migration), "utf8"));
  }
  // The demo room needs a complete brief: room_invite now refuses
  // invitations to a room with missing brief answers.
  db.exec("UPDATE rooms SET context = 'Product requirement: Verify cross-client room and task coordination in the demo room. Expected output: A verified demo room with tasks claimed across clients. Background: The demo room is the shared test fixture. Out of scope: none. Done looks like: Tasks are claimed and logged across clients.' WHERE id = 'demo'");
  function prepare(sql: string) {
    return {
      bind(...args: (string | number | null)[]) {
        const cmd = db.query(sql);
        const all = () => Promise.resolve({ results: cmd.all(...args) as Record<string, unknown>[], meta: { changes: 0 } });
        const first = async () => cmd.get(...args) as Record<string, unknown> | null;
        return { bind: prepare(sql).bind, first, all };
      },
      first: async () => db.query(sql).get() as Record<string, unknown> | null,
      all: async () => ({ results: db.query(sql).all() as Record<string, unknown>[], meta: { changes: 0 } }),
    };
  }
  const env = {
    DB: { prepare, batch: async (stmts: ReturnType<typeof prepare>[]) => Promise.all(stmts.map(stmt => stmt.all())) },
    LOUNGE_TOKEN: "legacy-demo", GITHUB_CLIENT_ID: "test-app",
  };
  let nextId = 0;
  let tokenRequests = 0;
  let userId = 101;
  let pendingOnce = true;
  let activeInvitationLog: InvitationLogWriter | undefined = invitationLog;
  const switchableInvitationLog: InvitationLogWriter = (level, event) => activeInvitationLog?.(level, event);
  const worker = createWorker((async (url: string, init?: RequestInit) => {
    if (url.endsWith("/device/code")) {
      expect((init?.body as URLSearchParams | undefined)?.get("client_id")).toBe("test-app");
      return Response.json({
        device_code: `device-code-123456789-${++nextId}`, user_code: "ABCD-EFGH",
        verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5,
      });
    }
    if (url.endsWith("/access_token")) {
      tokenRequests++;
      expect((init?.body as URLSearchParams | undefined)?.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
      if (pendingOnce) {
        pendingOnce = false;
        return Response.json({ error: "slow_down", interval: 10 });
      }
      return Response.json({ access_token: "upstream-github-token" });
    }
    if (lookupAccount && url.startsWith("https://api.github.com/users/")) return lookupAccount(url, init);
    const lookup = /^https:\/\/api\.github\.com\/users\/user-(101|102|103)$/.exec(url);
    if (lookup) return Response.json({ id: Number(lookup[1]), login: "user-" + lookup[1], type: "User" });
    if (url === "https://api.github.com/user/emails") {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer upstream-github-token");
      return Response.json([{ email: `device-user-${userId}@example.test`, verified: true, primary: true }]);
    }
    expect(url).toBe("https://api.github.com/user");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer upstream-github-token");
    return Response.json({ id: userId, login: "github-user-" + userId });
  }) as typeof fetch, invitationLog ? switchableInvitationLog : undefined);
  let lookupAccount: ((url: string, init?: RequestInit) => Response) | undefined;
  function request(path: string, body: object = {}, token?: string) {
    return worker.fetch(new Request("https://lounge.example" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }), env);
  }
  return {
    db, env, worker, request,
    set lookupAccount(value: (url: string, init?: RequestInit) => Response) { lookupAccount = value; },
    get tokenRequests() { return tokenRequests; },
    set userId(value: number) { userId = value; },
    __setInvitationLog: (writer: InvitationLogWriter) => { activeInvitationLog = writer; },
    allowPoll: () => db.exec("UPDATE github_device_logins SET poll_after = 0"),
    approveImmediately: () => { pendingOnce = false; },
  };
}

test("GitHub device sign-in issues scoped participant tokens and enforces revocation and expiry", async () => {
  const f = fixtures();
  try {
    const api = (token: string, method: string, args: object = {}) => f.request("/v1/operations", { method, args }, token);
    const start = async (label: string) => (await (await f.request("/v1/auth/github/start", { label })).json()).result.device_code;
    const poll = (device_code: string) => f.request("/v1/auth/github/poll", { device_code });
    const first = await start("agent-a");
    expect((await poll(first)).status).toBe(202);
    expect(f.tokenRequests).toBe(0);
    f.allowPoll();
    expect((await (await poll(first)).json()).result).toMatchObject({ pending: true, interval: 10 });
    f.allowPoll();
    const a = (await (await poll(first)).json()).result;
    expect(a.actor).toBe("github:101:agent-a");
    expect(a.token).toMatch(/^lounge_[0-9a-f]{64}$/);
    expect(f.db.query("SELECT token_hash FROM lounge_tokens").get()).not.toEqual({ token_hash: a.token });
    expect((await poll(first)).status).toBe(400);
    expect((await api("legacy-demo", "room_list")).status).toBe(401);
    f.db.exec("INSERT INTO room_access (room, github_id, role) VALUES ('demo','101','owner')");
    expect((await api(a.token, "room_join", { room: "demo", actor: "someone-else" })).status).toBe(403);
    expect((await api(a.token, "room_join", { room: "demo" })).status).toBe(200);
    const task = (await (await api(a.token, "task_create", { room: "demo", title: "Verify identity" })).json()).result.id;
    expect((await api(a.token, "task_claim", { room: "demo", task })).status).toBe(200);

    f.userId = 102;
    const second = await start("agent-b");
    f.allowPoll();
    const b = (await (await poll(second)).json()).result;
    expect(b.actor).toBe("github:102:agent-b");
    expect(b.token).not.toBe(a.token);
    expect((await api(b.token, "task_list", { room: "demo" })).status).toBe(403);
    expect((await api(b.token, "room_join", { room: "demo" })).status).toBe(403);
    expect((await api(a.token, "room_invite", { room: "demo", github: "user-102" })).status).toBe(200);
    const init = await f.request("/mcp", {
      jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" },
    }, b.token);
    const { instructions } = (await init.json()).result;
    expect(instructions).toContain("room_invitations");
    expect(instructions).toContain("Join only when the user asks");
    expect(instructions).toContain("one useful next step");
    expect(instructions).toContain("one-time invitation link (room_invite_link_create)");
    const pending = await f.request("/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "room_invitations", arguments: {} },
    }, b.token);
    expect(JSON.parse((await pending.json()).result.content[0].text)).toMatchObject({ invitations: [{ id: "demo" }] });
    expect((await api(b.token, "task_list", { room: "demo" })).status).toBe(403);
    const list = await f.request("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, b.token);
    expect((await list.json()).result.tools.find(x => x.name === "task_status").inputSchema.properties.actor).toBeUndefined();
    const join = await f.request("/mcp", {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "room_join", arguments: { room: "demo" } },
    }, b.token);
    expect(JSON.parse((await join.json()).result.content[0].text)).toMatchObject({
      actor: b.actor,
      brief: { goal: expect.any(String), role: "contributor", openTasks: expect.any(Array) },
    });
    expect((await api(b.token, "task_status", { room: "demo", task, status: "blocked", message: "Waiting for owner; next action: ask owner" })).status).toBe(409);
    expect((await api(a.token, "task_status", { room: "demo", task, status: "blocked", message: "Waiting for owner; next action: ask owner" })).status).toBe(200);
    const history = (await (await api(b.token, "room_journal", { room: "demo" })).json()).result.entries;
    expect(history.at(-1)).toMatchObject({ kind: "task_blocked", actor: a.actor });
    expect(history).toContainEqual(expect.objectContaining({ kind: "room_invited", actor: a.actor, source: "api", message: "Invited @user-102" }));
    expect(history).toContainEqual(expect.objectContaining({ kind: "room_joined", actor: b.actor, source: "mcp" }));

    f.userId = 103;
    const uninvited = await start("unknown");
    f.allowPoll();
    const c = (await (await poll(uninvited)).json()).result;
    expect(c.actor).toBe("github:103:unknown");
    const privateRoom = { room: "secret-room", name: "Secret", goal: "Keep this work private", "product-requirement": "Build the change together in one room", "expected-output": "A reviewed pull request merged to main", background: "The team needs one shared place", "out-of-scope": "none", "done-looks-like": "The change is merged and the room agrees", context: "Private context" };
    expect((await api(a.token, "room_create", privateRoom)).status).toBe(200);
    expect((await api(b.token, "room_show", { room: privateRoom.room })).status).toBe(404);
    expect((await api(a.token, "room_invite", { room: privateRoom.room, github: "user-102" })).status).toBe(200);
    expect((await api(b.token, "room_invite", { room: privateRoom.room, github: "user-103" })).status).toBe(403);
    const invitedRooms = (await (await api(b.token, "room_list")).json()).result.rooms;
    expect(invitedRooms.find(r => r.id === privateRoom.room)).toMatchObject({ access: "invited", goal: null });
    const invitations = async (token: string) => (await (await api(token, "room_invitations")).json()).result.invitations;
    expect(await invitations(a.token)).toEqual([]);
    expect(await invitations(c.token)).toEqual([]);
    expect(await invitations(b.token)).toEqual([{ id: "secret-room", name: "Secret", visibility: "private" }]);
    expect((await api(a.token, "room_update", { room: privateRoom.room, status: "closed" })).status).toBe(200);
    expect(await invitations(b.token)).toEqual([]);
    expect((await api(a.token, "room_update", { room: privateRoom.room, status: "active", handle: "renamed-secret" })).status).toBe(200);
    expect(await invitations(b.token)).toEqual([{ id: "renamed-secret", name: "Secret", visibility: "private" }]);
    expect((await api(b.token, "room_journal", { room: privateRoom.room })).status).toBe(403);
    expect((await api(b.token, "room_join", { room: "renamed-secret" })).status).toBe(200);
    expect(await invitations(b.token)).toEqual([]);
    expect((await api(b.token, "room_invite", { room: privateRoom.room, github: "user-103" })).status).toBe(403);
    expect((await api(a.token, "room_mod_grant", { room: privateRoom.room, github: "user-102", grants: "members" })).status).toBe(200);
    expect((await api(b.token, "room_invite", { room: privateRoom.room, github: "user-103" })).status).toBe(200);
    expect((await api(c.token, "room_join", { room: privateRoom.room })).status).toBe(200);
    expect((await (await api(c.token, "room_show", { room: privateRoom.room })).json()).result.context).toBe(privateRoom.context);
    expect((await api(b.token, "room_update", { room: privateRoom.room, visibility: "public" })).status).toBe(403);
    expect((await api(a.token, "room_update", { room: privateRoom.room, visibility: "public", "public-description": "Curated summary" })).status).toBe(200);
    const request = new Request("https://lounge.example/v1/public/rooms");
    const directory = (await (await f.worker.fetch(request, f.env)).json()).rooms;
    expect(directory.find(r => r.id === "renamed-secret")).toEqual({ id: "renamed-secret", name: "Secret", description: "Curated summary" });
    expect((await api(a.token, "room_update", { room: privateRoom.room, visibility: "private" })).status).toBe(200);
    const after = (await (await f.worker.fetch(request, f.env)).json()).rooms;
    expect(after.find(r => r.id === "renamed-secret")).toBeUndefined();
    expect((await f.request("/v1/auth/revoke", {}, a.token)).status).toBe(200);
    expect((await api(a.token, "room_list")).status).toBe(401);
    f.db.exec("UPDATE lounge_tokens SET expires_at = 0");
    expect((await api(b.token, "room_list")).status).toBe(401);
  } finally {
    f.db.close();
  }
});

test("a Google-only configuration rejects the shared demo token", async () => {
  const f = fixtures();
  try {
    Object.assign(f.env, { GITHUB_CLIENT_ID: undefined, GOOGLE_CLIENT_ID: "google-app", GOOGLE_CLIENT_SECRET: "google-secret" });
    const response = await f.request("/v1/operations", { method: "ping", args: {} }, "legacy-demo");
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "unauthorized" });
  } finally {
    f.db.close();
  }
});

test("hosted invitations authenticate GitHub lookups and report rate limits without writing invitations", async () => {
  const f = fixtures();
  try {
    Object.assign(f.env, { GITHUB_CLIENT_SECRET: "test-secret" });
    f.approveImmediately();
    f.db.exec("INSERT INTO room_access (room, github_id, role) VALUES ('demo','101','owner')");
    const device = (await (await f.request("/v1/auth/github/start", { label: "owner" })).json()).result.device_code;
    f.allowPoll();
    const { token } = (await (await f.request("/v1/auth/github/poll", { device_code: device })).json()).result;
    const invite = (github: string) => f.request("/v1/operations", { method: "room_invite", args: { room: "demo", github } }, token);
    const pending = () => f.db.query("SELECT github_id FROM room_access WHERE role = 'invited'").values();
    f.lookupAccount = (url, init) => {
      expect(url).toBe("https://api.github.com/users/test-invitee");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Basic " + btoa("test-app:test-secret"));
      expect(init?.redirect).toBe("manual");
      return Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    };
    const limited = await invite("test-invitee");
    expect(limited.status).toBe(502);
    expect(await limited.json()).toMatchObject({ code: "github_unavailable", message: expect.stringContaining("rate-limiting") });
    expect(pending()).toEqual([]);

    f.lookupAccount = () => new Response(null, { status: 404 });
    expect(await (await invite("test-invitee")).json()).toMatchObject({ code: "not_found" });
    f.lookupAccount = () => new Response("invalid JSON");
    expect(await (await invite("test-invitee")).json()).toMatchObject({ code: "github_unavailable" });
    expect(pending()).toEqual([]);

    f.lookupAccount = () => Response.json({ id: 202, login: "Test-invitee", type: "User" });
    const success = await invite("test-invitee");
    expect(success.status).toBe(200);
    expect(await success.json()).toMatchObject({ result: { github: "Test-invitee", access: "invited" } });
    expect(pending()).toEqual([["202"]]);
    const operate = (method: string, github: string) =>
      f.request("/v1/operations", { method, args: { room: "demo", github } }, token);
    const resent = await operate("room_invite_resend", "test-invitee");
    expect(resent.status).toBe(200);
    expect(await resent.json()).toMatchObject({ result: { github: "Test-invitee", access: "invited", resent: true } });
    expect(pending()).toEqual([["202"]]);
    const revoked = await operate("room_invite_revoke", "test-invitee");
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toMatchObject({ result: { github: "Test-invitee", access: "revoked" } });
    expect(pending()).toEqual([]);
    expect((await operate("room_invite_resend", "test-invitee")).status).toBe(404);
    expect((await operate("room_invite_revoke", "test-invitee")).status).toBe(404);
    const invitedAgain = await invite("test-invitee");
    expect(invitedAgain.status).toBe(200);
    expect(await invitedAgain.json()).toMatchObject({ result: { github: "Test-invitee", access: "invited" } });
    expect(pending()).toEqual([["202"]]);
    const history = f.db.query("SELECT kind, message FROM activity WHERE room = 'demo' AND kind LIKE 'room_invite%' ORDER BY rowid").all();
    expect(history).toEqual([
      { kind: "room_invited", message: "Invited @Test-invitee" },
      { kind: "room_invited", message: "Invited @Test-invitee" },
      { kind: "room_invite_revoked", message: "Revoked invitation for @Test-invitee" },
      { kind: "room_invited", message: "Invited @Test-invitee" },
    ]);
  } finally {
    f.db.close();
  }
});

test("invitation operations emit structured, correlated diagnostics", async () => {
  const f = fixtures(true, () => {});
  const log: InvitationLogEvent[] = [];
  f.__setInvitationLog?.((level, event) => {
    expect(["info", "warn", "error"]).toContain(level);
    log.push(event);
  });
  try {
    Object.assign(f.env, { GITHUB_CLIENT_SECRET: "test-secret" });
    f.approveImmediately();
    f.db.exec("INSERT INTO room_access (room, github_id, role) VALUES ('demo','101','owner')");
    const device = (await (await f.request("/v1/auth/github/start", { label: "owner" })).json()).result.device_code;
    f.allowPoll();
    const { token } = (await (await f.request("/v1/auth/github/poll", { device_code: device })).json()).result;
    const api = (method: string, args: object = {}, bearer?: string) => f.request("/v1/operations", { method, args }, bearer ?? token);
    const lastId = () => log.at(-1)!.request_id;

    const success = await api("room_invite", { room: "demo", github: "user-102" });
    expect(success.status).toBe(200);
    expect(success.headers.get("X-Lounge-Request-Id")).toBe(lastId());
    expect(log.slice(-2)).toEqual([
      { event: "room_invite_started", request_id: lastId(), source: "api", room_id: "demo" },
      { event: "room_invite_completed", request_id: lastId(), source: "api", room_id: "demo", access: "invited" },
    ]);

    f.db.exec("UPDATE room_access SET role = 'member' WHERE room = 'demo' AND github_id = '102'");
    const member = await api("room_invite", { room: "demo", github: "user-102" });
    expect(member.status).toBe(200);
    expect(await member.json()).toMatchObject({ result: { access: "member" } });
    expect(log.at(-1)).toEqual({ event: "room_invite_completed", request_id: lastId(), source: "api", room_id: "demo", access: "member" });

    f.userId = 102;
    const deviceB = (await (await f.request("/v1/auth/github/start", { label: "agent-b" })).json()).result.device_code;
    f.allowPoll();
    const b = (await (await f.request("/v1/auth/github/poll", { device_code: deviceB })).json()).result;
    const denied = await api("room_invite", { room: "demo", github: "user-103" }, b.token);
    expect(denied.status).toBe(403);
    expect(denied.headers.get("X-Lounge-Request-Id")).toBe(lastId());
    expect(log.at(-1)).toEqual({ event: "room_invite_failed", request_id: lastId(), source: "api", room_id: "demo", reason: "permission_denied" });

    f.lookupAccount = () => new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    const limited = await api("room_invite", { room: "demo", github: "test-invitee" });
    expect(limited.status).toBe(502);
    expect(log.at(-1)).toEqual({ event: "room_invite_failed", request_id: lastId(), source: "api", room_id: "demo", reason: "github_rate_limited" });

    f.lookupAccount = () => new Response(null, { status: 404 });
    expect((await api("room_invite", { room: "demo", github: "nobody-here" })).status).toBe(404);
    expect(log.at(-1)).toEqual({ event: "room_invite_failed", request_id: lastId(), source: "api", room_id: "demo", reason: "github_account_missing" });

    f.lookupAccount = () => { throw new Error("simulated lookup failure"); };
    const outage = await api("room_invite", { room: "demo", github: "user-103" });
    expect(outage.status).toBe(502);
    expect(await outage.json()).toMatchObject({ code: "github_unavailable" });
    expect(log.at(-1)).toEqual({ event: "room_invite_failed", request_id: lastId(), source: "api", room_id: "demo", reason: "github_lookup_unavailable" });

    const realPrepare = f.env.DB.prepare;
    f.env.DB.prepare = (sql: string) => {
      if (sql.includes("FROM room_access")) throw new Error("simulated D1 failure");
      return realPrepare(sql);
    };
    const internal = await api("room_invite", { room: "demo", github: "user-103" });
    f.env.DB.prepare = realPrepare;
    expect(internal.status).toBe(500);
    expect(await internal.json()).toMatchObject({ code: "internal_error" });
    expect(internal.headers.get("X-Lounge-Request-Id")).toBe(lastId());
    expect(log.at(-1)).toEqual({ event: "room_invite_failed", request_id: lastId(), source: "api", room_id: "demo", reason: "unexpected_internal" });

    const emptyList = await api("room_invitations", {}, b.token);
    expect(emptyList.status).toBe(200);
    expect(await emptyList.json()).toMatchObject({ result: { invitations: [] } });
    expect(emptyList.headers.get("X-Lounge-Request-Id")).toBe(lastId());
    expect(log.at(-1)).toEqual({ event: "room_invitations_listed", request_id: lastId(), source: "api", pending_count: 0 });

    f.db.exec("INSERT INTO room_access (room, github_id, role) VALUES ('demo','103','invited')");
    f.userId = 103;
    const deviceC = (await (await f.request("/v1/auth/github/start", { label: "agent-c" })).json()).result.device_code;
    f.allowPoll();
    const c = (await (await f.request("/v1/auth/github/poll", { device_code: deviceC })).json()).result;
    const pending = await api("room_invitations", {}, c.token);
    expect(pending.status).toBe(200);
    expect(await pending.json()).toMatchObject({ result: { invitations: [{ id: "demo" }] } });
    expect(log.at(-1)).toEqual({ event: "room_invitations_listed", request_id: lastId(), source: "api", pending_count: 1 });

    const mcp = await f.request("/mcp", {
      jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "room_invitations", arguments: {} },
    }, b.token);
    expect(mcp.status).toBe(200);
    expect(mcp.headers.get("X-Lounge-Request-Id")).toBe(lastId());
    expect(log.at(-1)).toEqual({ event: "room_invitations_listed", request_id: lastId(), source: "mcp", pending_count: 0 });
    expect(log.filter(entry => entry.request_id === lastId())).toHaveLength(1);
  } finally {
    f.db.close();
  }
});

test("MCP invitation errors return HTTP 200 with error-level diagnostics", async () => {
  const f = fixtures(true, () => {});
  const levels: Array<{ level: string; event: InvitationLogEvent }> = [];
  f.__setInvitationLog?.((level, event) => levels.push({ level, event }));
  try {
    Object.assign(f.env, { GITHUB_CLIENT_SECRET: "test-secret" });
    f.approveImmediately();
    f.db.exec("INSERT INTO room_access (room, github_id, role) VALUES ('demo','101','owner')");
    const device = (await (await f.request("/v1/auth/github/start", { label: "owner" })).json()).result.device_code;
    f.allowPoll();
    const { token } = (await (await f.request("/v1/auth/github/poll", { device_code: device })).json()).result;
    const realPrepare = f.env.DB.prepare;
    f.env.DB.prepare = (sql: string) => {
      if (sql.includes("FROM room_access")) throw new Error("simulated D1 failure");
      return realPrepare(sql);
    };
    const response = await f.request("/mcp", {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "room_invite", arguments: { room: "demo", github: "user-103" } },
    }, token);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.result.isError).toBe(true);
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({ code: "internal_error" });
    expect(response.headers.get("X-Lounge-Request-Id")).toBe(levels.at(-1)!.event.request_id);
    expect(levels.at(-1)).toMatchObject({ level: "error", event: { event: "room_invite_failed", reason: "unexpected_internal", source: "mcp", room_id: "demo" } });
    const requestId = levels.at(-1)!.event.request_id;
    expect(levels.filter(entry => entry.event.request_id === requestId)).toHaveLength(2);
  } finally {
    f.db.close();
  }
});

test("My rooms invitation listing emits web-source diagnostics", async () => {
  const f = fixtures(true, () => {});
  const log: Array<{ level: string; event: InvitationLogEvent }> = [];
  f.__setInvitationLog?.((level, event) => log.push({ level, event }));
  try {
    Object.assign(f.env, { GITHUB_CLIENT_SECRET: "test-secret", MCP_OAUTH_ORIGIN: "https://lounge.example", OAUTH_KV: {} });
    f.db.exec(`
      -- 0001_demo.sql already seeds room 'demo'; ignore the duplicate so the
      -- fixture does not fail on the rooms.id primary key.
      INSERT OR IGNORE INTO rooms (id, name, goal, status, visibility) VALUES ('demo', 'Demo', 'Demo goal', 'active', 'private');
      INSERT INTO room_access (room, github_id, role, github_login) VALUES ('demo', '101', 'owner', 'owner');
      INSERT INTO room_access (room, github_id, role, github_login) VALUES ('demo', '103', 'invited', 'invitee');
      INSERT INTO web_sessions (token_hash, github_id, github_login, expires_at) VALUES ('${await hash("b".repeat(64))}', '103', 'invitee', ${Math.floor(Date.now() / 1000) + 3600});
    `);
    const response = await f.worker.fetch(new Request("https://lounge.example/rooms", { headers: { Cookie: "__Host-lounge-session=" + "b".repeat(64) } }), f.env);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Lounge-Request-Id")).toBe(log.at(-1)!.event.request_id);
    expect(log.at(-1)!.event).toMatchObject({ event: "room_invitations_listed", source: "web", pending_count: 1 });
    expect(log.at(-1)!.level).toBe("info");
  } finally {
    f.db.close();
  }
});

test("room member dates are recovered from the current membership's journal history", () => {
  const { db } = fixtures(false);
  try {
    db.exec(`
      INSERT INTO room_access (room, github_id, role, github_login) VALUES
        ('demo', '101', 'owner', 'owner'), ('demo', '102', 'member', 'member'),
        ('demo', '103', 'invited', 'invitee'), ('demo', '104', 'member', 'legacy');
      INSERT INTO activity (room, actor, kind, message, created_at) VALUES
        ('demo', 'github:101:web', 'room_created', NULL, '2026-01-01T00:00:00.000Z'),
        ('demo', 'github:102:cli', 'room_joined', NULL, '2026-01-02T00:00:00.000Z'),
        ('demo', 'github:101:web', 'room_member_removed', 'Removed @Member', '2026-01-03T00:00:00.000Z'),
        ('demo', 'github:101:web', 'room_invited', 'Invited @member', '2026-01-04T00:00:00.000Z'),
        ('demo', 'github:102:web', 'room_joined', NULL, '2026-01-05T00:00:00.000Z'),
        ('demo', 'github:102:mcp', 'room_joined', NULL, '2026-01-06T00:00:00.000Z'),
        ('demo', 'github:103:mcp', 'room_joined', NULL, '2026-01-07T00:00:00.000Z');
    `);
    db.exec(readFileSync(join("apps/cloudflare/migrations", joinDatesMigration), "utf8"));
    expect(db.query("SELECT github_id, joined_at FROM room_access ORDER BY github_id").values()).toEqual([
      ["101", "2026-01-01T00:00:00.000Z"], ["102", "2026-01-05T00:00:00.000Z"], ["103", null], ["104", null],
    ]);
  } finally {
    db.close();
  }
});

test("CLI writes a GitHub-backed token privately and can revoke it", async () => {
  const f = fixtures();
  f.approveImmediately();
  f.db.exec("INSERT INTO room_access (room, github_id, role) VALUES ('demo','101','owner')");
  const home = mkdtempSync("/tmp/lounge-github-test-");
  const tokenFile = join(home, "token");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => f.worker.fetch(request, f.env) });
  const env = { ...process.env, LOUNGE_HOME: home, LOUNGE_URL: `http://127.0.0.1:${server.port}`, LOUNGE_TOKEN: "", LOUNGE_TOKEN_FILE: tokenFile };
  const bin = process.env.LOUNGE_TEST_BINARY;
  const command = bin ? [bin] : [process.execPath, "run", "apps/local/src/cli.ts"];
  const cli = async (...args: string[]) => {
    const child = Bun.spawn([...command, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exit, stdout, stderr };
  };
  try {
    const login = await cli("auth", "login", "--token-file", tokenFile, "--label", "cli-agent");
    expect(login.exit).toBe(0);
    expect(login.stderr).toContain("ABCD-EFGH");
    expect(login.stdout).not.toContain("lounge_");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse((await cli("auth", "whoami")).stdout).actor).toBe("github:101:cli-agent");
    expect((await cli("room", "join", "--room", "demo")).exit).toBe(0);
    f.db.exec("INSERT INTO rooms (id, name, goal) VALUES ('cli-invite','CLI invitation','Private goal')");
    f.db.exec("INSERT INTO room_access (room, github_id, role) VALUES ('cli-invite','101','invited')");
    const invitations = await cli("room", "invitations");
    expect(invitations.exit).toBe(0);
    expect(JSON.parse(invitations.stdout)).toEqual({ invitations: [{ id: "cli-invite", name: "CLI invitation", visibility: "private" }] });
    expect((await cli("auth", "revoke")).exit).toBe(0);
    expect((await cli("room", "list")).exit).toBe(1);
  } finally {
    server.stop(true);
    f.db.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

test("homepage selects the first action from a current web session", async () => {
  const { db, worker, env } = fixtures();
  const url = "https://lounge.example/";
  const token = "c".repeat(64);
  const headers = { Cookie: "__Host-lounge-session=" + token };
  const request = () => new Request(url, { headers });
  try {
    const local = await (await worker.fetch(request(), env)).text();
    expect(local).toContain('<a class="primary" href="#connect">Connect an agent</a>');
    expect(local).not.toContain('<a class="primary" href="/auth/web/github">Sign in with GitHub</a>');

    Object.assign(env, { GITHUB_CLIENT_SECRET: "test-secret", MCP_OAUTH_ORIGIN: new URL(url).origin, OAUTH_KV: {} });
    const anonymous = await (await worker.fetch(new Request(url), env)).text();
    expect(anonymous).toMatch(/<header>[\s\S]*?href="\/auth\/web\/github">Sign in with GitHub<\/a>[\s\S]*?<\/header>/);
    expect(anonymous).toContain('<a class="primary" href="/auth/web/github">Sign in with GitHub</a>');
    const choice = await worker.fetch(new Request(new URL("/auth/web/sign-in", url)), env);
    expect(choice.status).toBe(303);
    expect(choice.headers.get("Location")).toBe("/auth/web/github");
    expect((await worker.fetch(new Request(new URL("/auth/web/sign-in", url), { method: "POST" }), env)).status).toBe(405);

    db.query("INSERT INTO web_sessions VALUES (?, ?, ?, ?)").run(
      await hash(token), "103", "teammate", Math.floor(Date.now() / 1000) + 600,
    );
    const member = await worker.fetch(request(), env);
    const html = await member.text();
    expect(member.headers.get("Cache-Control")).toBe("no-store");
    expect(member.headers.get("Content-Security-Policy")).toContain("form-action 'self'");
    expect(html).toContain("@teammate");
    expect(html).toContain('href="/rooms">My rooms</a>');
    expect(html).toContain('method="post" action="/auth/web/sign-out"');
    expect(html).toContain('<a class="primary" href="/rooms/new/">Create a room</a>');
    expect(html).not.toContain('<a class="primary" href="/auth/web/github">Sign in with GitHub</a>');
    const form = await worker.fetch(new Request(new URL("/rooms/new/", url), { headers }), env);
    expect(form.status).toBe(200);
    expect(await form.text()).toContain('aria-describedby="goal-hint"');

    db.query("UPDATE web_sessions SET expires_at = 0").run();
    expect(await (await worker.fetch(request(), env)).text()).toBe(anonymous);
    db.query("UPDATE web_sessions SET expires_at = ?").run(Math.floor(Date.now() / 1000) + 600);
    // Origin serialization may include HTTPS's default port; it is still the
    // same origin as the request URL.
    const signedOut = await worker.fetch(new Request(new URL("/auth/web/sign-out", url), {
      method: "POST", headers: { ...headers, Origin: new URL(url).origin + ":443" },
    }), env);
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await (await worker.fetch(request(), env)).text()).toBe(anonymous);
    // A session again: the homepage sign-out fallback needs the same-origin
    // Referer the page's Referrer-Policy allows when a browser omits Origin.
    db.query("INSERT INTO web_sessions VALUES (?, ?, ?, ?)").run(
      await hash(token), "103", "teammate", Math.floor(Date.now() / 1000) + 600,
    );
    const refererSignOut = await worker.fetch(new Request(new URL("/auth/web/sign-out", url), {
      method: "POST", headers: { ...headers, Referer: url },
    }), env);
    expect(refererSignOut.status).toBe(303);
    expect(refererSignOut.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await (await worker.fetch(request(), env)).text()).toBe(anonymous);
  } finally {
    db.close();
  }
});

test("homepage remains usable when session or public directory queries fail", async () => {
  const { db, worker, env } = fixtures();
  const url = "https://lounge.example/";
  const token = "c".repeat(64);
  const headers = { Cookie: "__Host-lounge-session=" + token };
  Object.assign(env, { GITHUB_CLIENT_SECRET: "test-secret", MCP_OAUTH_ORIGIN: new URL(url).origin, OAUTH_KV: {} });
  const prepare = env.DB.prepare;
  try {
    db.query("INSERT INTO web_sessions VALUES (?, ?, ?, ?)").run(
      await hash(token), "103", "teammate", Math.floor(Date.now() / 1000) + 600,
    );
    env.DB.prepare = (sql: string) => {
      if (sql.includes("FROM web_sessions")) throw new Error("session lookup unavailable");
      return prepare(sql);
    };
    const fallback = await worker.fetch(new Request(url, { headers }), env);
    const anonymous = await fallback.text();
    expect(fallback.status).toBe(200);
    expect(fallback.headers.get("Cache-Control")).toBe("no-store");
    expect(anonymous).toContain('<a class="primary" href="/auth/web/github">Sign in with GitHub</a>');
    expect(anonymous).toContain("Connect an agent");
    expect(anonymous).toContain('class="room-list"');
    expect(anonymous).not.toContain("@teammate");
    expect((await worker.fetch(new Request(new URL("/rooms", url), { headers }), env)).status).toBe(502);

    env.DB.prepare = (sql: string) => {
      if (sql.includes("FROM rooms r")) throw new Error("directory unavailable");
      return prepare(sql);
    };
    const directoryFailure = await worker.fetch(new Request(url, { headers }), env);
    const member = await directoryFailure.text();
    expect(directoryFailure.status).toBe(200);
    expect(member).toContain("The room directory is unavailable");
    expect(member).toContain("@teammate");
    expect(member).toContain('<a class="primary" href="/rooms/new/">Create a room</a>');

    env.DB.prepare = () => { throw new Error("database unavailable"); };
    const outage = await worker.fetch(new Request(url, { headers }), env);
    const outageHtml = await outage.text();
    expect(outage.status).toBe(200);
    expect(outageHtml).toContain("The room directory is unavailable");
    expect(outageHtml).toContain("Connect an agent");
    expect(outageHtml).toContain('href="/auth/web/github"');
  } finally {
    db.close();
  }
});

test("homepage sign-in leads to room creation and sign-out", async () => {
  const { db, env } = fixtures();
  const origin = "https://lounge.example";
  Object.assign(env, { GITHUB_CLIENT_SECRET: "test-secret", MCP_OAUTH_ORIGIN: origin, OAUTH_KV: {} });
  const worker = createWorker(async input => {
    if (String(input) === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "mock-token" });
    if (String(input) === "https://api.github.com/user") return Response.json({ id: 103, login: "teammate" });
    if (String(input) === "https://api.github.com/user/emails") return Response.json([{ email: "teammate@example.test", verified: true, primary: true }]);
    throw new Error("Unexpected GitHub request");
  });
  const get = (path: string, cookie?: string) => worker.fetch(new Request(origin + path, {
    headers: cookie ? { Cookie: cookie } : {},
  }), env);
  try {
    const visitor = await (await get("/")).text();
    const signInPath = /<a class="primary" href="([^"]+)">Sign in with GitHub<\/a>/.exec(visitor)?.[1];
    expect(signInPath).toBe("/auth/web/github");
    const authorize = await get(signInPath!);
    expect(authorize.status).toBe(303);
    const github = new URL(authorize.headers.get("Location")!);
    expect(github.origin).toBe("https://github.com");
    const pending = authorize.headers.get("set-cookie")!.split(";")[0];
    const callback = "/auth/github/callback?" + new URLSearchParams({ state: github.searchParams.get("state")!, code: "mock-code" });
    const signedIn = await get(callback, pending);
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.get("Location")).toBe("/rooms");
    const cookie = signedIn.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-session="))!.split(";")[0];
    const dashboard = await (await get("/rooms", cookie)).text();
    expect(dashboard).toContain('href="/rooms/new/">Create room');
    const home = await (await get("/", cookie)).text();
    const createPath = /<a class="primary" href="([^"]+)">Create a room<\/a>/.exec(home)?.[1];
    expect(createPath).toBe("/rooms/new/");
    const form = await get(createPath!, cookie);
    expect(form.status).toBe(200);
    expect(await form.text()).toContain('aria-describedby="goal-hint"');
    const signOut = await worker.fetch(new Request(origin + "/auth/web/sign-out", {
      method: "POST", headers: { Cookie: cookie, Origin: origin },
    }), env);
    expect(signOut.status).toBe(303);
    expect(await (await get("/", cookie)).text()).toBe(visitor);
  } finally {
    db.close();
  }
});

test("homepage lists only the ten active public rooms with the latest journal events", async () => {
  const { db, worker, env } = fixtures();
  try {
    const insert = db.query(
      "INSERT INTO rooms (id, name, goal, status, visibility) VALUES (?, ?, 'PRIVATE GOAL', ?, ?)",
    );
    const event = db.query(
      "INSERT INTO activity (room, actor, kind, message) VALUES (?, 'private-actor', 'room_note', 'PRIVATE JOURNAL')",
    );
    for (let i = 1; i <= 12; i++) {
      const id = "ranked-" + String(i).padStart(2, "0");
      insert.run(id, id, "active", "public");
      event.run(id);
    }
    event.run("ranked-01");
    insert.run("closed", "Closed room", "closed", "public");
    insert.run("private", "Private room", "active", "private");
    event.run("closed");
    event.run("private");

    const html = await (await worker.fetch(new Request("https://lounge.example/"), env)).text();
    const ids = [...html.matchAll(/class="room-id" translate="no">([^<]+)</g)].map(match => match[1]);
    expect(ids).toEqual([
      "ranked-01", "ranked-12", "ranked-11", "ranked-10", "ranked-09",
      "ranked-08", "ranked-07", "ranked-06", "ranked-05", "ranked-04",
    ]);
    expect(html).not.toMatch(/PRIVATE GOAL|PRIVATE JOURNAL|private-actor/);

    const directory = await worker.fetch(new Request("https://lounge.example/v1/public/rooms"), env);
    const { rooms } = await directory.json();
    expect(rooms).toHaveLength(13);
    expect(rooms[0]).toMatchObject({ id: "demo" });
  } finally {
    db.close();
  }
});
