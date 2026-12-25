import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hash } from "../../apps/cloudflare/auth";
import type { InvitationLogEvent, InvitationLogWriter } from "../../apps/cloudflare/observability";
import type { D1 } from "../../apps/cloudflare/store";
import { createWorker } from "../../apps/cloudflare/worker";

const origin = "https://lounge.example";
const session = (letter: string) => `__Host-lounge-session=${letter.repeat(64)}`;

function applyMigrations(db: Database, sentHistory = true) {
  for (const migration of ["0001_demo.sql", "0002_workflow.sql", "0003_auth.sql", "0004_room_access.sql",
    "0005_web_sessions.sql", "0006_room_activity_attribution.sql", "0007_room_projects.sql", "0008_room_roles.sql",
    "0009_public_self_join.sql", "0010_room_handles.sql", "0011_room_knowledge.sql", "0012_room_member_join_dates.sql",
    "0013_room_brief.sql", "0014_task_parent.sql", "0015_task_claim_timestamps.sql", "0016_google_oauth.sql",
    "0017_room_invite_links.sql", "0018_account_linking.sql", "0019_task_tags.sql", "0020_account_usernames.sql", "0022_targeted_invites.sql", ...(sentHistory ? ["0023_sent_invitations.sql", "0024_same_email_merge.sql"] : [])]) {
    db.exec(readFileSync(join("apps/cloudflare/migrations", migration), "utf8"));
  }
}

test("sent invitation migration retains evidenced legacy outcomes and unknown sender details", () => {
  const db = new Database(":memory:");
  try {
    applyMigrations(db, false);
    db.exec(`INSERT INTO room_access (room, github_id, github_login, role) VALUES
      ('demo', '901', 'legacy-pending', 'invited'), ('demo', '902', 'legacy-accepted', 'member'), ('demo', '903', 'unknown-pending', 'invited');
      INSERT INTO activity (room, actor, actor_login, kind, message, created_at) VALUES
      ('demo', 'github:101:web', 'sender', 'room_invited', 'Invited @legacy-pending', '2026-01-01T09:00:00Z'),
      ('demo', 'github:101:web', 'sender', 'room_invited', 'Invited @legacy-accepted', '2026-01-01T09:01:00Z'),
      ('demo', 'github:902:web', 'legacy-accepted', 'room_joined', NULL, '2026-01-01T09:02:00Z'),
      ('demo', 'github:902:api', 'legacy-accepted', 'room_joined', NULL, '2026-01-01T09:03:00Z'),
      ('demo', 'github:101:web', 'sender', 'room_invited', 'Invited @legacy-revoked', '2026-01-01T09:04:00Z'),
      ('demo', 'github:101:web', 'sender', 'room_invite_revoked', 'Revoked invitation for @legacy-revoked', '2026-01-01T09:05:00Z');`);
    db.exec(readFileSync(join("apps/cloudflare/migrations", "0023_sent_invitations.sql"), "utf8"));
    const records = db.query("SELECT target_login, status, sent_by_login, sent_at, status_at, accepted_by FROM room_direct_invites ORDER BY target_login").all();
    expect(records).toEqual([
      { target_login: "legacy-accepted", status: "accepted", sent_by_login: "sender", sent_at: "2026-01-01T09:01:00Z", status_at: "2026-01-01T09:02:00Z", accepted_by: "902" },
      { target_login: "legacy-pending", status: "pending", sent_by_login: "sender", sent_at: "2026-01-01T09:00:00Z", status_at: null, accepted_by: null },
      { target_login: "legacy-revoked", status: "revoked", sent_by_login: "sender", sent_at: "2026-01-01T09:04:00Z", status_at: "2026-01-01T09:05:00Z", accepted_by: null },
      { target_login: "unknown-pending", status: "pending", sent_by_login: null, sent_at: null, status_at: null, accepted_by: null },
    ]);
  } finally { db.close(); }
});

function d1From(db: Database): D1 {
  const statement = (sql: string) => ({
    bind(...args: (string | number | null)[]) {
      const bound = () => db.query(sql);
      return {
        first: async () => bound().get(...args) as Record<string, unknown> | null,
        all: async () => ({ results: bound().all(...args) as Record<string, unknown>[], meta: { changes: 0 } }),
        bind: statement(sql).bind,
      };
    },
    first: async () => db.query(sql).get() as Record<string, unknown> | null,
    all: async () => ({ results: db.query(sql).all() as Record<string, unknown>[], meta: { changes: 0 } }),
  });
  return { prepare: statement, batch: async statements => Promise.all(statements.map(item => item.all())) };
}

function fixtures(invitationLog?: InvitationLogWriter) {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  applyMigrations(db);
  db.exec(`
    INSERT INTO rooms (id, name, goal, product_requirement, expected_output, background, out_of_scope, done_looks_like, context, status, visibility) VALUES
      ('links-room', 'Links room', 'Verify invitation links together',
        'Exercise one-time invitation links end to end', 'Every invitation link check passes in CI',
        'The invitation link test fixture', 'none', 'Every check passes and the room agrees', 'Member-only working notes', 'active', 'private'),
      ('second-room', 'Second room', 'Verify link scoping together',
        'Keep link management room-scoped', 'Links stay scoped to their room', 'The scoping fixture', 'none', 'Scoping checks pass', '', 'active', 'private'),
      ('no-brief-room', 'No brief room', 'Half a brief only', '', '', '', '', '', '', 'active', 'private'),
      ('closed-links', 'Closed room', 'Used to verify closed rooms',
        'Was a complete brief', 'Was expected', 'none', 'none', 'Was done', '', 'closed', 'private');
    INSERT INTO room_access (room, github_id, role, grants, mod_rank, github_login) VALUES
      ('links-room','101','owner',NULL,0,'room-owner'),
      ('links-room','601','member','members',1,'members-mod'),
      ('links-room','602','member','content',2,'content-mod'),
      ('links-room','603','member',NULL,NULL,'plain-member'),
      ('links-room','604','banned',NULL,NULL,'banned-user'),
      ('links-room','605','invited',NULL,NULL,'invited-person'),
      ('links-room','google:gsub-42','invited',NULL,NULL,'google-invited'),
      ('second-room','101','owner',NULL,0,'room-owner'),
      ('no-brief-room','101','owner',NULL,0,'room-owner'),
      ('closed-links','101','owner',NULL,0,'room-owner');
    INSERT INTO lounge_tokens (token_hash, github_id, github_login, actor, expires_at) VALUES
      ('${new Bun.CryptoHasher("sha256").update("lounge_" + "1".repeat(64)).digest("hex")}','101','room-owner','github:101:api',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("lounge_" + "2".repeat(64)).digest("hex")}','601','members-mod','github:601:api',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("lounge_" + "3".repeat(64)).digest("hex")}','602','content-mod','github:602:api',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("lounge_" + "4".repeat(64)).digest("hex")}','603','plain-member','github:603:api',unixepoch()+3600);
    INSERT INTO web_sessions (token_hash, github_id, github_login, expires_at) VALUES
      ('${new Bun.CryptoHasher("sha256").update("a".repeat(64)).digest("hex")}','101','room-owner',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("b".repeat(64)).digest("hex")}','604','banned-user',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("c".repeat(64)).digest("hex")}','506','web-other',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("d".repeat(64)).digest("hex")}','google:gsub-42','google-invited',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("e".repeat(64)).digest("hex")}','google:gsub-777','google-recipient',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("f".repeat(64)).digest("hex")}','555','link-recipient',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("9".repeat(64)).digest("hex")}','507','web-third',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("8".repeat(64)).digest("hex")}','603','plain-member',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("7".repeat(64)).digest("hex")}','602','content-mod',unixepoch()+3600),
      ('${new Bun.CryptoHasher("sha256").update("6".repeat(64)).digest("hex")}','601','members-mod',unixepoch()+3600);
  `);
  const identityFetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "google-browser-token" });
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
      return Response.json({ sub: "gsub-777", email: "someone@example.test", email_verified: true, name: "Google Recipient" });
    }
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "github-browser-token" });
    if (url === "https://api.github.com/user") return Response.json({ id: 555, login: "link-recipient" });
    if (url === "https://api.github.com/user/emails") return Response.json([{ email: "link-recipient@example.test", verified: true, primary: true }]);
    if (url === "https://api.github.com/users/web-other") return Response.json({ id: 506, login: "web-other", type: "User" });
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
  const worker = createWorker(identityFetch, invitationLog);
  const env = {
    DB: d1From(db),
    GITHUB_CLIENT_ID: "test-app", GITHUB_CLIENT_SECRET: "test-secret",
    GOOGLE_CLIENT_ID: "test-google", GOOGLE_CLIENT_SECRET: "test-google-secret",
    MCP_OAUTH_ORIGIN: origin,
  };
  const api = async (token: string | null, method: string, args: object = {}) =>
    await worker.fetch(new Request(`${origin}/v1/operations`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ method, args }),
    }), env);
  const web = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(origin + path, { redirect: "manual", ...init }), env);
  const postForm = (path: string, cookie: string, body: Record<string, string>, source = origin) =>
    web(path, { method: "POST", headers: { Origin: source, Cookie: cookie }, body: new URLSearchParams(body) });
  const result = async (token: string, method: string, args: object = {}) => {
    const response = await api(token, method, args);
    const body = await response.json() as { ok?: boolean; code?: string; message?: string; result?: Record<string, unknown> };
    expect(body.ok).toBe(true);
    return body.result!;
  };
  const failure = async (token: string | null, method: string, args: object, code: string, status: number) => {
    const response = await api(token, method, args);
    const body = await response.json() as { ok?: boolean; code?: string; result?: Record<string, unknown> };
    expect(response.status).toBe(status);
    expect(body.code).toBe(code);
    return body;
  };
  const createLink = async (token: string, room = "links-room") =>
    await result(token, "room_invite_link_create", { room }) as
      { room: string; invitation: string; path: string; expires_at: string };
  const tokenOf = (link: { path: string }) => link.path.slice("/invite/".length);
  return { db, env, worker, api, web, postForm, result, failure, createLink, tokenOf };
}

test("invitation link creation requires the members grant and a complete brief, and stores only the hash", async () => {
  const f = fixtures();
  try {
    const owner = "lounge_" + "1".repeat(64);
    const members = "lounge_" + "2".repeat(64);
    const content = "lounge_" + "3".repeat(64);
    const plain = "lounge_" + "4".repeat(64);
    const created = await f.createLink(owner);
    expect(created.room).toBe("links-room");
    expect(created.invitation).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(created.path).toMatch(/^\/invite\/[A-Za-z0-9_-]{43}$/);
    const expires = Date.parse(created.expires_at);
    const days = (expires - Date.now()) / 86400000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);
    expect(await f.result(members, "room_invite_link_create", { room: "links-room" })).toHaveProperty("path");
    await f.failure(content, "room_invite_link_create", { room: "links-room" }, "forbidden", 403);
    await f.failure(plain, "room_invite_link_create", { room: "links-room" }, "forbidden", 403);
    await f.failure(null, "room_invite_link_create", { room: "links-room" }, "unauthorized", 401);
    const noBrief = await f.api(owner, "room_invite_link_create", { room: "no-brief-room" });
    expect(noBrief.status).toBe(400);
    expect(((await noBrief.json()) as { message: string }).message).toContain("product-requirement");
    await f.failure(owner, "room_invite_link_create", { room: "closed-links" }, "conflict", 409);

    // Only the SHA-256 hash is stored; the raw token appears nowhere else.
    const token = f.tokenOf(created);
    const row = f.db.query("SELECT * FROM room_invite_links WHERE id = ?").get(created.invitation) as Record<string, unknown>;
    expect(row.token_hash).toBe(await hash(token));
    expect(Object.keys(row)).not.toContain("token");
    expect(JSON.stringify(row)).not.toContain(token);
    const activity = f.db.query("SELECT kind, message, actor FROM activity WHERE room = 'links-room' ORDER BY id").all() as { kind: string; message: string | null; actor: string }[];
    const createdEvents = activity.filter(row => row.kind === "room_invite_link_created");
    expect(createdEvents[0]).toMatchObject({ kind: "room_invite_link_created", actor: "github:101:api" });
    expect(createdEvents[0].message).toContain("expiring");
    expect(JSON.stringify(activity)).not.toContain(token);
  } finally {
    f.db.close();
  }
});

test("list and revoke are room-scoped, idempotent-safe, and never return the secret", async () => {
  const f = fixtures();
  try {
    const owner = "lounge_" + "1".repeat(64);
    const members = "lounge_" + "2".repeat(64);
    const first = await f.createLink(owner);
    const secondRoomLink = await f.createLink(owner, "second-room");
    const listed = await f.result(owner, "room_invite_link_list", { room: "links-room" }) as { room: string; links: { id: string; created_at: string; expires_at: string; status: string }[] };
    expect(listed.links).toHaveLength(1);
    expect(listed.links[0]).toMatchObject({ id: first.invitation, status: "active" });
    expect(listed.links[0]).toMatchObject({ created_by_name: "room-owner", redeemed_by_name: null, redeemed_at: null });
    expect(JSON.stringify(listed)).not.toContain(f.tokenOf(first));
    expect(JSON.stringify(listed)).not.toContain("invite/");
    expect(JSON.stringify(listed)).not.toContain("token_hash");
    await f.failure("lounge_" + "3".repeat(64), "room_invite_link_list", { room: "links-room" }, "forbidden", 403);
    await f.failure(owner, "room_invite_link_revoke", { room: "links-room", invitation: "not-a-uuid" }, "invalid_request", 400);
    // A link from another room does not exist here and its existence is not revealed.
    await f.failure(owner, "room_invite_link_revoke", { room: "links-room", invitation: secondRoomLink.invitation }, "not_found", 404);
    await f.failure(owner, "room_invite_link_list", { room: "closed-links" }, "conflict", 409);
    const revoked = await f.result(members, "room_invite_link_revoke", { room: "links-room", invitation: first.invitation }) as { status: string };
    expect(revoked.status).toBe("revoked");
    await f.failure(owner, "room_invite_link_revoke", { room: "links-room", invitation: first.invitation }, "conflict", 409);
    expect((f.db.query("SELECT revoked_by, redeemed_by FROM room_invite_links WHERE id = ?").get(first.invitation) as Record<string, unknown>))
      .toMatchObject({ revoked_by: "601", redeemed_by: null });
    const after = await f.result(owner, "room_invite_link_list", { room: "links-room" }) as { links: { status: string }[] };
    expect(after.links[0].status).toBe("revoked");
  } finally {
    f.db.close();
  }
});

test("redemption is provider-neutral, single-use, and refuses ineligible accounts without consuming", async () => {
  const f = fixtures();
  try {
    const owner = "lounge_" + "1".repeat(64);
    const hasAccess = (githubId: string) =>
      Boolean(f.db.query("SELECT 1 FROM room_access WHERE room = 'links-room' AND github_id = ?").get(githubId));

    // A banned account is refused and the link stays redeemable.
    const first = await f.createLink(owner);
    const bannedPost = await f.postForm(`/invite/${f.tokenOf(first)}`, session("b"), {});
    expect(bannedPost.status).toBe(404);
    expect((f.db.query("SELECT redeemed_by FROM room_invite_links WHERE id = ?").get(first.invitation) as Record<string, unknown>).redeemed_by).toBeNull();

    // The Google account redeems: member, join date, participant, journal.
    const acceptPage = await f.web(`/invite/${f.tokenOf(first)}`, { headers: { Cookie: session("e") } });
    const acceptHtml = await acceptPage.text();
    expect(acceptHtml).toContain("been invited to Links room");
    expect(acceptHtml).not.toContain("Exercise one-time invitation links");
    expect(acceptHtml).not.toContain("Member-only working notes");
    const joined = await f.postForm(`/invite/${f.tokenOf(first)}`, session("e"), {});
    expect(joined.status).toBe(303);
    expect(joined.headers.get("Location")).toBe("/rooms/links-room?joined=1");
    const roomPage = await (await f.web("/rooms/links-room?joined=1", { headers: { Cookie: session("e") } })).text();
    expect(roomPage).toContain("Your brief for this room");
    expect(roomPage).toContain("@google-recipient");
    const access = f.db.query("SELECT role, joined_at FROM room_access WHERE room = 'links-room' AND github_id = ?").get("google:gsub-777") as Record<string, unknown>;
    expect(access.role).toBe("member");
    expect(access.joined_at).toBeTruthy();
    expect(f.db.query("SELECT name FROM members WHERE room = 'links-room' AND actor = 'google:gsub-777:web'").get()).toBeTruthy();
    const accepted = f.db.query("SELECT actor, kind, message FROM activity WHERE kind = 'room_invite_link_accepted'").get() as Record<string, unknown>;
    expect(accepted).toMatchObject({ kind: "room_invite_link_accepted", actor: "google:gsub-777:web" });
    expect(JSON.stringify(accepted)).not.toContain(f.tokenOf(first));
    const sent = await (await f.web("/rooms/links-room/members", { headers: { Cookie: session("a") } })).text();
    expect(sent).toContain("Accepted by @google-recipient");
    expect(sent).not.toContain(f.tokenOf(first));

    // Single-use: another account cannot redeem, and the winner keeps its membership.
    expect(hasAccess("google:gsub-777")).toBe(true);
    const secondAttempt = await f.postForm(`/invite/${f.tokenOf(first)}`, session("c"), {});
    expect(secondAttempt.status).toBe(404);
    expect(hasAccess("506")).toBe(false);
    // A used link reads as unavailable to an invited (not yet joined) account too.
    expect((await f.web(`/invite/${f.tokenOf(first)}`, { headers: { Cookie: session("d") } })).status).toBe(404);
    expect((f.db.query("SELECT redeemed_by FROM room_invite_links WHERE id = ?").get(first.invitation) as Record<string, unknown>).redeemed_by).toBe("google:gsub-777");

    // An invited account is promoted by redemption.
    const promoted = await f.createLink(owner);
    expect((await f.postForm(`/invite/${f.tokenOf(promoted)}`, session("d"), {})).status).toBe(303);
    expect((f.db.query("SELECT role FROM room_access WHERE room = 'links-room' AND github_id = 'google:gsub-42'").get() as Record<string, unknown>).role).toBe("member");

    // An existing owner or member is redirected without consuming the link.
    const existing = await f.createLink(owner);
    const memberVisit = await f.web(`/invite/${f.tokenOf(existing)}`, { headers: { Cookie: session("a") } });
    expect(memberVisit.status).toBe(303);
    expect(memberVisit.headers.get("Location")).toBe("/rooms/links-room");
    const memberPost = await f.postForm(`/invite/${f.tokenOf(existing)}`, session("a"), {});
    expect(memberPost.status).toBe(303);
    expect(memberPost.headers.get("Location")).toBe("/rooms/links-room");
    expect((f.db.query("SELECT redeemed_by FROM room_invite_links WHERE id = ?").get(existing.invitation) as Record<string, unknown>).redeemed_by).toBeNull();
    const otherJoins = await f.postForm(`/invite/${f.tokenOf(existing)}`, session("c"), {});
    expect(otherJoins.status).toBe(303);
    expect(otherJoins.headers.get("Location")).toBe("/rooms/links-room?joined=1");

    // A GitHub account redeems the same provider-neutral link.
    const githubLink = await f.createLink(owner);
    expect((await f.postForm(`/invite/${f.tokenOf(githubLink)}`, session("f"), {})).status).toBe(303);
    expect((f.db.query("SELECT role FROM room_access WHERE room = 'links-room' AND github_id = '555'").get() as Record<string, unknown>).role).toBe("member");

    // Expired links fail without consumption for a fresh account, and an
    // existing member is redirected without consuming either.
    const expired = await f.createLink(owner);
    f.db.exec(`UPDATE room_invite_links SET expires_at = 1 WHERE id = '${expired.invitation}'`);
    expect((await f.postForm(`/invite/${f.tokenOf(expired)}`, session("9"), {})).status).toBe(404);
    const expiredMemberPost = await f.postForm(`/invite/${f.tokenOf(expired)}`, session("c"), {});
    expect(expiredMemberPost.status).toBe(303);
    expect(expiredMemberPost.headers.get("Location")).toBe("/rooms/links-room");
    expect((f.db.query("SELECT redeemed_by FROM room_invite_links WHERE id = ?").get(expired.invitation) as Record<string, unknown>).redeemed_by).toBeNull();

    // Revoked links fail without consumption.
    const revokedLink = await f.createLink(owner);
    await f.result(owner, "room_invite_link_revoke", { room: "links-room", invitation: revokedLink.invitation });
    expect((await f.postForm(`/invite/${f.tokenOf(revokedLink)}`, session("9"), {})).status).toBe(404);
    expect((f.db.query("SELECT redeemed_by FROM room_invite_links WHERE id = ?").get(revokedLink.invitation) as Record<string, unknown>).redeemed_by).toBeNull();
  } finally {
    f.db.close();
  }
});

test("two concurrent eligible accounts cannot both redeem one link", async () => {
  const f = fixtures();
  try {
    const link = await f.createLink("lounge_" + "1".repeat(64));
    const token = f.tokenOf(link);
    const [first, second] = await Promise.all([
      f.postForm(`/invite/${token}`, session("c"), {}),
      f.postForm(`/invite/${token}`, session("f"), {}),
    ]);
    const outcomes = [first.status, second.status].sort();
    expect(outcomes).toEqual([303, 404]);
    const joinedBy = ["506", "555"].filter(id =>
      f.db.query("SELECT 1 FROM room_access WHERE room = 'links-room' AND github_id = ? AND role = 'member'").get(id));
    expect(joinedBy).toHaveLength(1);
    const row = f.db.query("SELECT redeemed_by FROM room_invite_links WHERE id = ?").get(link.invitation) as { redeemed_by: string };
    expect(row.redeemed_by).toBe(joinedBy[0] === "506" ? "506" : "555");
  } finally {
    f.db.close();
  }
});

// Chrome follows Fetch's append-Origin algorithm for browser navigation
// forms: no-referrer produces Origin: null; strict-origin retains the origin
// on same-origin requests while omitting the token-bearing path from Referer.
for (const provider of ["google", "github"] as const) {
  for (const signedIn of [true, false]) {
    test(`invite join works for ${provider} ${signedIn ? "already signed in" : "after browser sign-in"}`, async () => {
      const f = fixtures();
      try {
        const link = await f.createLink("lounge_" + "1".repeat(64));
        const accountId = provider === "google" ? "google:gsub-777" : "555";
        let cookie = session(provider === "google" ? "e" : "f");
        if (!signedIn) {
          const prompt = await f.web(link.path);
          expect(prompt.status).toBe(200);
          expect(await prompt.text()).not.toContain("Links room");
          const start = await f.web(`/auth/web/${provider}?next=${encodeURIComponent(link.path)}`);
          expect(start.status).toBe(303);
          const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
          const pending = start.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-web-login="))!.split(";")[0];
          const callback = await f.web(`/auth/${provider}/callback?` + new URLSearchParams({ state, code: "test-provider-code" }),
            { headers: { Cookie: pending } });
          expect(callback.status).toBe(303);
          expect(callback.headers.get("Location")).toBe(link.path);
          cookie = callback.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-session="))!.split(";")[0];
        }

        const page = await f.web(link.path, { headers: { Cookie: cookie } });
        expect(page.status).toBe(200);
        expect(page.headers.get("Cache-Control")).toBe("no-store");
        const html = await page.text();
        expect(html).toContain("Join Links room");
        expect(html).not.toContain("Member-only working notes");
        expect((await f.web("/rooms/links-room", { headers: { Cookie: cookie } })).status).toBe(404);

        // Refusing an opaque or hostile Origin must leave the link usable.
        const rejected = await f.postForm(link.path, cookie, {}, "null");
        expect(rejected.status).toBe(403);
        expect(await rejected.text()).toContain("Open the invitation link again in the same browser");
        expect(rejected.headers.get("Referrer-Policy")).toBe("no-referrer");
        expect(f.db.query("SELECT redeemed_by FROM room_invite_links WHERE id = ?").get(link.invitation)).toEqual({ redeemed_by: null });

        const policy = page.headers.get("Referrer-Policy");
        const browserHeaders = policy === "no-referrer" ? { Origin: "null" } : { Origin: origin, Referer: `${origin}/` };
        const joined = await f.web(link.path, { method: "POST", headers: { Cookie: cookie, ...browserHeaders }, body: new URLSearchParams({}) });
        expect(joined.status).toBe(303);
        expect(policy).toBe("strict-origin");
        expect(joined.headers.get("Location")).toBe("/rooms/links-room?joined=1");
        expect(f.db.query("SELECT role FROM room_access WHERE room = 'links-room' AND github_id = ?").get(accountId)).toEqual({ role: "member" });
        expect(f.db.query("SELECT redeemed_by FROM room_invite_links WHERE id = ?").get(link.invitation)).toEqual({ redeemed_by: accountId });
        const actor = provider === "google" ? `${accountId}:web` : `github:${accountId}:web`;
        expect(f.db.query("SELECT source FROM activity WHERE room = 'links-room' AND actor = ? AND kind = 'room_invite_link_accepted'").get(actor)).toEqual({ source: "web" });
        expect((await f.web("/rooms/links-room", { headers: { Cookie: cookie } })).status).toBe(200);
        expect((await f.postForm(link.path, session("9"), {})).status).toBe(404);
      } finally { f.db.close(); }
    });
  }
}

test("invite sign-in pages are no-store, no-referrer, and preserve the invitation path through sign-in", async () => {
  const f = fixtures();
  try {
    const link = await f.createLink("lounge_" + "1".repeat(64));
    const invitePath = link.path;
    const signedOut = await f.web(invitePath);
    expect(signedOut.status).toBe(200);
    expect(signedOut.headers.get("Cache-Control")).toBe("no-store");
    expect(signedOut.headers.get("Referrer-Policy")).toBe("no-referrer");
    const signedOutHtml = await signedOut.text();
    expect(signedOutHtml).toContain('href="/auth/web/sign-in?next=%2Finvite%2F');
    expect(signedOutHtml).not.toContain("Links room");
    // POST without a same-origin request is refused before any state changes.
    expect((await f.web(invitePath, { method: "POST", headers: { Origin: "https://example.com", Cookie: session("c") } })).status).toBe(403);
    expect((await f.web(invitePath, { method: "POST", headers: { Cookie: session("c") } })).status).toBe(403);
    expect((f.db.query("SELECT redeemed_by FROM room_invite_links WHERE id = ?").get(link.invitation) as Record<string, unknown>).redeemed_by).toBeNull();

    // The chooser carries the exact invitation path to Google, and the
    // callback returns to it.
    const chooser = await (await f.web(`/auth/web/sign-in?next=${encodeURIComponent(invitePath)}`)).text();
    expect(chooser).toContain('href="/auth/web/google?next=%2Finvite%2F');
    expect(chooser).toContain("Have an invitation link? Sign in with either Google or GitHub to accept it.");
    const authorize = await f.web(`/auth/web/google?next=${encodeURIComponent(invitePath)}`);
    expect(authorize.status).toBe(303);
    const upstream = new URL(authorize.headers.get("Location")!);
    expect(upstream.origin).toBe("https://accounts.google.com");
    const loginCookie = authorize.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-web-login="))!.split(";")[0];
    const callback = `/auth/google/callback?${new URLSearchParams({ state: upstream.searchParams.get("state")!, code: "test-google-code" })}`;
    const returned = await f.web(callback, { headers: { Cookie: loginCookie } });
    expect(returned.status).toBe(303);
    expect(returned.headers.get("Location")).toBe(invitePath);
    const sessionCookie = returned.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-session="))!.split(";")[0];

    // A malformed or foreign return path falls back to My rooms.
    const foreign = await f.web(`/auth/web/google?next=${encodeURIComponent("/invite/tooshort")}`);
    const foreignState = new URL(foreign.headers.get("Location")!).searchParams.get("state")!;
    const foreignLogin = foreign.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-web-login="))!.split(";")[0];
    const foreignReturn = await f.web(`/auth/google/callback?${new URLSearchParams({ state: foreignState, code: "test-google-code" })}`, { headers: { Cookie: foreignLogin } });
    expect(foreignReturn.headers.get("Location")).toBe("/rooms");

    // Redeem the link through the preserved path.
    const accept = await f.postForm(invitePath, sessionCookie, {});
    expect(accept.status).toBe(303);
    expect(accept.headers.get("Location")).toBe("/rooms/links-room?joined=1");
    const profile = f.db.query("SELECT github_id FROM web_sessions WHERE token_hash = ?")
      .get(new Bun.CryptoHasher("sha256").update(sessionCookie.split("=")[1]).digest("hex")) as { github_id: string };
    expect(profile.github_id).toBe("google:gsub-777");
    expect((await f.web(invitePath)).status, "signed-out link after redemption").toBe(200);

    // Invalid token shapes stay neutral: a malformed path is a plain 404, and
    // a well-formed unknown token shows the same generic signed-out prompt as
    // any other link, without revealing that anything is different.
    expect((await f.web("/invite/tooshort")).status).toBe(404);
    const unknownToken = await f.web(`/invite/${"g".repeat(43)}`);
    expect(unknownToken.status).toBe(200);
    expect(await unknownToken.text()).not.toContain("Links room");
  } finally {
    f.db.close();
  }
});

test("My rooms has a provider-neutral Accept button and a single audited invitation acceptance", async () => {
  const f = fixtures();
  try {
    // The Google account already has a pending invitation. A GitHub account
    // receives an equivalent pending access row, independent of the UI.
    f.db.exec("INSERT INTO room_access (room, github_id, role, github_login) VALUES ('links-room', '555', 'invited', 'link-recipient')");
    const path = "/rooms/links-room?accept-invitation=1";
    for (const [cookie, accountId, actor] of [[session("d"), "google:gsub-42", "google:gsub-42:web"], [session("f"), "555", "github:555:web"]]) {
      const dashboard = await f.web("/rooms", { headers: { Cookie: cookie } });
      const html = await dashboard.text();
      expect(html).toContain('action="/rooms/links-room?accept-invitation=1"');
      expect(html).toContain('aria-label="Accept invitation to Links room"');
      expect(html).not.toContain("Member-only working notes");
      expect((await f.postForm(path, cookie, {}, "https://other.example")).status).toBe(403);
      const results = await Promise.all([f.postForm(path, cookie, {}), f.postForm(path, cookie, {})]);
      expect(results.map(response => response.status).sort()).toEqual([200, 303]);
      expect(results.find(response => response.status === 303)?.headers.get("Location")).toBe("/rooms/links-room?joined=1");
      expect(await results.find(response => response.status === 200)!.text()).toContain("already joined this room");
      expect(f.db.query("SELECT role FROM room_access WHERE room = 'links-room' AND github_id = ?").get(accountId)).toEqual({ role: "member" });
      expect(f.db.query("SELECT COUNT(*) AS n FROM activity WHERE room = 'links-room' AND actor = ? AND kind = 'room_joined' AND source = 'web'").get(actor)).toEqual({ n: 1 });
      const updated = await (await f.web("/rooms", { headers: { Cookie: cookie } })).text();
      expect(updated).not.toContain('action="/rooms/links-room?accept-invitation=1"');
      expect(updated).toContain('/rooms/links-room');
      expect((await f.web("/rooms/links-room", { headers: { Cookie: cookie } })).status).toBe(200);
    }
  } finally { f.db.close(); }
});

test("stale or wrong-account Accept requests cannot create membership or disclose private room details", async () => {
  const f = fixtures();
  try {
    const path = "/rooms/links-room?accept-invitation=1";
    const wrong = await f.postForm(path, session("c"), {});
    expect(wrong.status).toBe(404);
    const html = await wrong.text();
    expect(html).toContain("signed in as @web-other");
    expect(html).toContain("sent to a different account");
    expect(html).not.toContain("Links room");
    expect(html).not.toContain("google-invited");
    f.db.exec("DELETE FROM room_access WHERE room = 'links-room' AND github_id = 'google:gsub-42'");
    expect((await f.postForm(path, session("d"), {})).status).toBe(404);
    expect(f.db.query("SELECT * FROM room_access WHERE room = 'links-room' AND github_id = 'google:gsub-42'").get()).toBeNull();
    // Closing a room invalidates pending direct invitations. Unlike links,
    // current direct invitations have no separate expiry timestamp.
    f.db.exec("UPDATE rooms SET visibility = 'public', self_join = 1 WHERE id = 'second-room'");
    f.db.exec("INSERT INTO room_access (room, github_id, role) VALUES ('second-room', '555', 'invited')");
    const publicAccept = "/rooms/second-room?accept-invitation=1";
    expect((await f.postForm(publicAccept, session("c"), {})).status).toBe(404);
    expect(f.db.query("SELECT * FROM room_access WHERE room = 'second-room' AND github_id = '506'").get()).toBeNull();
    f.db.exec("UPDATE rooms SET status = 'closed' WHERE id = 'second-room'");
    const closed = await f.postForm(publicAccept, session("f"), {});
    expect(closed.status).toBe(404);
    expect(await closed.text()).toContain("expired");
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'second-room' AND github_id = '555'").get()).toEqual({ role: "invited" });
    expect(f.db.query("SELECT COUNT(*) AS n FROM activity WHERE kind = 'room_joined'").get()).toEqual({ n: 0 });
  } finally { f.db.close(); }
});

test("the members page creates, lists, and revokes links without showing the secret twice", async () => {
  const f = fixtures();
  try {
    const roster = "/rooms/links-room/members";
    const membersHtml = await (await f.web(roster, { headers: { Cookie: session("a") } })).text();
    expect(membersHtml).toContain("GitHub username");
    expect(membersHtml).toContain("Create one-time invite link");
    expect(membersHtml).toContain("Usable once");
    const created = await f.postForm(roster, session("a"), { action: "create_link" });
    expect(created.status).toBe(200);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    const createdHtml = await created.text();
    const token = /value="[^"]*\/invite\/([A-Za-z0-9_-]{43})"/.exec(createdHtml)?.[1];
    expect(token).toBeTruthy();
    expect([...createdHtml.matchAll(new RegExp(token!, "g"))]).toHaveLength(1);
    expect(createdHtml).toContain("expires");
    expect(createdHtml).toContain("Copy the full link now");

    const listed = await (await f.web(roster, { headers: { Cookie: session("a") } })).text();
    const managementId = /name="invitation" value="([0-9a-f-]{36})"/.exec(listed)?.[1];
    expect(managementId).toBeTruthy();
    expect(listed).toContain("One-time link ");
    expect(listed).toContain("Sent invitations");
    expect(listed).toContain("Pending");
    expect(listed).toContain("Last sent by @room-owner");
    expect(listed).toContain("confirm('Revoke this invitation?')");
    expect(listed).not.toContain(token!);

    const revoked = await f.postForm(roster, session("a"), { action: "revoke_link", invitation: managementId! });
    expect(revoked.status).toBe(303);
    const revokedHtml = await (await f.web(roster, { headers: { Cookie: session("a") } })).text();
    expect(revokedHtml).toContain("Revoked");
    expect((await f.postForm(`/invite/${token}`, session("c"), {})).status).toBe(404);
    // The roster is moderator-only: a member without the members grant and a
    // non-member both see no roster (and therefore no links) at all.
    expect((await f.web(roster, { headers: { Cookie: session("8") } })).status).toBe(404);
    expect((await f.web(roster, { headers: { Cookie: session("c") } })).status).toBe(404);
    const contentMod = await f.web(roster, { headers: { Cookie: session("7") } });
    expect(contentMod.status).toBe(200);
    const contentHtml = await contentMod.text();
    expect(contentHtml).not.toContain("Sent invitations");
    expect(contentHtml).not.toContain(managementId!);
    expect(contentHtml).not.toContain("@invited-person");
    const membersMod = await f.web(roster, { headers: { Cookie: session("6") } });
    expect(membersMod.status).toBe(200);
    expect(await membersMod.text()).toContain("Sent invitations");
  } finally {
    f.db.close();
  }
});

test("sent invitations retain direct history, record link failures, and resend one live record", async () => {
  const f = fixtures();
  try {
    const roster = "/rooms/links-room/members";
    const owner = session("a");
    const view = async () => (await f.web(roster, { headers: { Cookie: owner } })).text();
    expect((await f.postForm(roster, owner, { action: "invite", github: "web-other" })).status).toBe(303);
    const direct = f.db.query("SELECT id, sent_by_account, status FROM room_direct_invites WHERE room = 'links-room' AND target_account_id = '506'").get() as { id: string; sent_by_account: string; status: string };
    expect(direct).toMatchObject({ sent_by_account: "101", status: "pending" });
    expect((await f.postForm(roster, owner, { action: "resend_direct", invitation: direct.id })).status).toBe(303);
    expect(f.db.query("SELECT COUNT(*) AS n FROM room_direct_invites WHERE target_account_id = '506'").get()).toEqual({ n: 1 });
    expect((await f.postForm("/rooms/links-room?accept-invitation=1", session("c"), {})).status).toBe(303);
    expect(f.db.query("SELECT status, accepted_by FROM room_direct_invites WHERE id = ?").get(direct.id)).toEqual({ status: "accepted", accepted_by: "506" });
    expect(await view()).toContain("Accepted by @web-other");
    const legacy = f.db.query("SELECT id FROM room_direct_invites WHERE target_account_id = '605' AND status = 'pending'").get() as { id: string };
    expect((await f.postForm(roster, owner, { action: "revoke_direct", invitation: legacy.id })).status).toBe(303);
    expect(f.db.query("SELECT status FROM room_direct_invites WHERE id = ?").get(legacy.id)).toEqual({ status: "revoked" });
    expect(await view()).toContain("@invited-person");
    const created = await f.postForm(roster, owner, { action: "create_link" });
    const token = /value="[^\"]*\/invite\/([A-Za-z0-9_-]{43})"/.exec(await created.text())?.[1];
    expect(token).toBeTruthy();
    const link = f.db.query("SELECT id FROM room_invite_links WHERE token_hash = ?").get(await hash(token!)) as { id: string };
    expect((await f.postForm(`/invite/${token}`, session("b"), {})).status).toBe(404);
    expect(f.db.query("SELECT last_failure_reason, redeemed_at FROM room_invite_links WHERE id = ?").get(link.id)).toEqual({ last_failure_reason: "banned", redeemed_at: null });
    expect(await view()).toContain("Failed");
    const resent = await f.postForm(roster, owner, { action: "resend_link", invitation: link.id });
    expect(resent.status).toBe(200);
    const replacement = /value="[^\"]*\/invite\/([A-Za-z0-9_-]{43})"/.exec(await resent.text())?.[1];
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe(token);
    expect(f.db.query("SELECT COUNT(*) AS n FROM room_invite_links").get()).toEqual({ n: 1 });
    expect(f.db.query("SELECT last_failure_at, last_failure_reason FROM room_invite_links WHERE id = ?").get(link.id)).toEqual({ last_failure_at: null, last_failure_reason: null });
    expect((await f.postForm(`/invite/${token}`, session("f"), {})).status).toBe(404);
    expect((await f.postForm(`/invite/${replacement}`, session("f"), {})).status).toBe(303);
    expect(await view()).toContain("Accepted by @link-recipient");
    expect((await f.postForm(roster, session("7"), { action: "resend_link", invitation: link.id })).status).toBe(403);
    expect((await f.postForm(roster, session("7"), { action: "revoke_direct", invitation: legacy.id })).status).toBe(403);
  } finally { f.db.close(); }
});

test("a redeemer replaying their spent link cannot re-grant or promote membership", async () => {
  const f = fixtures();
  try {
    const owner = "lounge_" + "1".repeat(64);
    const link = await f.createLink(owner);
    const token = f.tokenOf(link);
    expect((await f.postForm(`/invite/${token}`, session("e"), {})).status).toBe(303);
    const acceptedCount = () =>
      (f.db.query("SELECT COUNT(*) AS n FROM activity WHERE kind = 'room_invite_link_accepted' AND actor = 'google:gsub-777:web'").get() as { n: number }).n;
    expect(acceptedCount()).toBe(1);
    // The owner removes the redeemer without a ban; replaying the spent link
    // redirects, but must not recreate the room_access row.
    expect((await f.result(owner, "room_member_remove", { room: "links-room", github: "google:gsub-777" })).banned).toBe(false);
    expect((await f.postForm(`/invite/${token}`, session("e"), {})).status).toBe(303);
    expect(f.db.query("SELECT 1 FROM room_access WHERE room = 'links-room' AND github_id = 'google:gsub-777'").get()).toBeNull();
    // Re-invited by username, the replay must not promote the invited row.
    f.db.exec(`INSERT INTO room_access (room, github_id, role, github_login) VALUES ('links-room','google:gsub-777','invited','google-recipient')`);
    expect((await f.postForm(`/invite/${token}`, session("e"), {})).status).toBe(303);
    expect((f.db.query("SELECT role FROM room_access WHERE room = 'links-room' AND github_id = 'google:gsub-777'").get() as Record<string, unknown>).role).toBe("invited");
    // One acceptance event total, and a sequential double-click adds none.
    expect(acceptedCount()).toBe(1);
    expect((await f.postForm(`/invite/${token}`, session("e"), {})).status).toBe(303);
    expect(acceptedCount()).toBe(1);
  } finally {
    f.db.close();
  }
});

test("link operations emit structured diagnostics without the token, hash, or URL", async () => {
  const log: InvitationLogEvent[] = [];
  const f = fixtures((_level, event) => log.push(event));
  try {
    const owner = "lounge_" + "1".repeat(64);
    const link = await f.createLink(owner);
    await f.result(owner, "room_invite_link_list", { room: "links-room" });
    await f.result(owner, "room_invite_link_revoke", { room: "links-room", invitation: link.invitation });
    await f.failure(owner, "room_invite_link_revoke", { room: "links-room", invitation: link.invitation }, "conflict", 409);
    await f.failure("lounge_" + "4".repeat(64), "room_invite_link_create", { room: "links-room" }, "forbidden", 403);
    const events = log.map(item => item.event);
    expect(events).toEqual([
      "room_invite_link_create_started", "room_invite_link_create_completed",
      "room_invite_link_listed",
      "room_invite_link_revoke_started", "room_invite_link_revoke_completed",
      "room_invite_link_revoke_started", "room_invite_link_revoke_failed",
      "room_invite_link_create_started", "room_invite_link_create_failed",
    ]);
    expect(log.filter(item => item.event === "room_invite_link_listed")).toHaveLength(1);
    expect(log[1]).toMatchObject({ room_id: "links-room", invitation_id: link.invitation, source: "api" });
    expect(log[2]).toMatchObject({ link_count: 1 });
    expect(log[6]).toMatchObject({ reason: "room_conflict" });
    const token = f.tokenOf(link);
    expect(JSON.stringify(log)).not.toContain(token);
    expect(JSON.stringify(log)).not.toContain("invite/");
  } finally {
    f.db.close();
  }
});
