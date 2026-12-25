import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { emailFingerprint, normalizeVerifiedEmail } from "../../apps/cloudflare/accounts";
import { hash } from "../../apps/cloudflare/auth";
import { confirmSameEmailMerge } from "../../apps/cloudflare/account-merge";
import type { D1 } from "../../apps/cloudflare/store";
import { createWorker } from "../../apps/cloudflare/worker";

// Contract coverage for canonical hosted accounts and verified-email linking
// (apps/cloudflare/accounts.ts, migration 0018). The plaintext email that
// providers return during sign-in is transient: these tests assert that it
// never reaches D1 rows, public/room pages, tokens, or activity, while the versioned
// HMAC fingerprint does.

const origin = "https://lounge.example";
const hmacKey = "test-account-link-hmac-key";
const sharedEmail = "person@link.test";
const verified = (email: string) => ({ email, verified: true, primary: true });

function applyMigrations(db: Database, seedBeforeLinking?: () => void) {
  const through0017 = ["0001_demo.sql", "0002_workflow.sql", "0003_auth.sql", "0004_room_access.sql",
    "0005_web_sessions.sql", "0006_room_activity_attribution.sql", "0007_room_projects.sql", "0008_room_roles.sql",
    "0009_public_self_join.sql", "0010_room_handles.sql", "0011_room_knowledge.sql", "0012_room_member_join_dates.sql",
    "0013_room_brief.sql", "0014_task_parent.sql", "0015_task_claim_timestamps.sql", "0016_google_oauth.sql",
    "0017_room_invite_links.sql"];
  for (const migration of through0017) {
    db.exec(readFileSync(join("apps/cloudflare/migrations", migration), "utf8"));
  }
  // Production applies 0018 against a live database, so the fixture seeds
  // the legacy rows before the backfill migration runs.
  seedBeforeLinking?.();
  db.exec(readFileSync(join("apps/cloudflare/migrations", "0018_account_linking.sql"), "utf8"));
  db.exec(readFileSync(join("apps/cloudflare/migrations", "0019_task_tags.sql"), "utf8"));
  db.exec(readFileSync(join("apps/cloudflare/migrations", "0020_account_usernames.sql"), "utf8"));
  db.exec(readFileSync(join("apps/cloudflare/migrations", "0021_container_status_journal.sql"), "utf8"));
  db.exec(readFileSync(join("apps/cloudflare/migrations", "0022_targeted_invites.sql"), "utf8"));
  db.exec(readFileSync(join("apps/cloudflare/migrations", "0023_sent_invitations.sql"), "utf8"));
  db.exec(readFileSync(join("apps/cloudflare/migrations", "0024_same_email_merge.sql"), "utf8"));
}

function d1From(db: Database): D1 {
  // The mock executes every statement synchronously and lets errors throw at
  // the call site, so a batch can run inside one real BEGIN...COMMIT exactly
  // like a D1 batch: a constraint failure rolls the whole batch back. The
  // resolver's fingerprint-race handling relies on that atomicity.
  const statement = (sql: string) => {
    const first = (...args: (string | number | null)[]) => db.query(sql).get(...args) as Record<string, unknown> | null;
    const all = (...args: (string | number | null)[]) =>
      ({ results: db.query(sql).all(...args) as Record<string, unknown>[], meta: { changes: 0 } });
    return {
      bind(...args: (string | number | null)[]) {
        return { first: () => first(...args), all: () => all(...args), bind: statement(sql).bind };
      },
      first: () => first(),
      all: () => all(),
    };
  };
  return {
    prepare: statement,
    batch: statements => {
      db.exec("BEGIN");
      try {
        const results = statements.map(item => item.all());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1;
}

function fixtures() {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const seed = () => db.exec(`
    INSERT INTO rooms (id, name, goal, product_requirement, expected_output, background, out_of_scope, done_looks_like, context, status, visibility) VALUES
      ('link-room', 'Link room', 'Verify verified-email linking together',
        'Exercise same-email linking end to end', 'Both sign-ins reach one account',
        'The account linking fixture', 'none', 'Every linking check passes', 'Member-only working notes', 'active', 'private'),
      ('mod-room', 'Moderator room', 'Verify roles survive linking',
        'A linked identity keeps its grants', 'The linked sign-in can invite',
        'The moderator fixture', 'none', 'Moderation works after linking', '', 'active', 'private'),
      ('ban-room', 'Banned room', 'Verify bans survive linking',
        'A banned account stays banned on every identity', 'The linked sign-in cannot re-enter',
        'The ban fixture', 'none', 'The ban holds after linking', '', 'active', 'private'),
      ('invited-room', 'Invited room', 'Verify invitations resolve through linking',
        'An invitation reaches the linked identity', 'The linked sign-in sees the invitation',
        'The invitation fixture', 'none', 'The invitation resolves', 'Member-only working notes', 'active', 'private');
    INSERT INTO room_access (room, github_id, role, grants, mod_rank, github_login) VALUES
      ('link-room','700','owner',NULL,0,'pioneer'),
      ('mod-room','700','member','members',1,'pioneer'),
      ('ban-room','700','banned',NULL,NULL,'pioneer'),
      ('link-room','800','invited',NULL,NULL,'invited-person'),
      ('invited-room','900','invited',NULL,NULL,'invited-person');
  `);
  applyMigrations(db, seed);
  let emailBehavior: "ok" | "denied" | "unverified" | "ambiguous" = "ok";
  let githubEmailOverride: string | null = null;
  let githubUserId = 700;
  let googleProfile: { sub: string; email: string | null; email_verified: boolean; name?: string } =
    { sub: "google-linker", email: sharedEmail, email_verified: true, name: "Google Linker" };
  const identityFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("Authorization");
    if (url === "https://github.com/login/device/code") {
      return Response.json({ device_code: "device-code-account-linking", user_code: "LINK-CODE", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 });
    }
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "linking-github-token" });
    if (url === "https://api.github.com/user") {
      expect(auth).toBe("Bearer linking-github-token");
      return Response.json({ id: githubUserId, login: `github-user-${githubUserId}` });
    }
    if (url === "https://api.github.com/user/emails") {
      if (emailBehavior === "denied") return new Response(null, { status: 403 });
      if (emailBehavior === "ambiguous") return Response.json([verified("primary-a@link.test"), verified("primary-b@link.test")]);
      if (emailBehavior === "unverified") return Response.json([{ email: `user${githubUserId}@example.test`, verified: false, primary: true }]);
      // Exactly one verified primary per GitHub account: user 700 proves the
      // shared address; everyone else proves their own, unless the test
      // overrides the reported address.
      return Response.json([verified(githubEmailOverride ?? (githubUserId === 700 ? sharedEmail : `user${githubUserId}@link.test`))]);
    }
    // The username-lookup endpoint behind direct GitHub-username invitations.
    const username = /^https:\/\/api\.github\.com\/users\/([A-Za-z0-9-]+)$/.exec(url)?.[1];
    if (username) return Response.json({ id: 850, login: username, type: "User" });
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "linking-google-token" });
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
      expect(auth).toBe("Bearer linking-google-token");
      if (!googleProfile.email) return Response.json({ sub: googleProfile.sub, email_verified: false, name: googleProfile.name });
      return Response.json({ ...googleProfile, email_verified: googleProfile.email_verified });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
  const worker = createWorker(identityFetch);
  const env: Record<string, unknown> = {
    DB: d1From(db),
    GITHUB_CLIENT_ID: "test-app", GITHUB_CLIENT_SECRET: "test-secret",
    GOOGLE_CLIENT_ID: "test-google", GOOGLE_CLIENT_SECRET: "test-google-secret",
    MCP_OAUTH_ORIGIN: origin,
    ACCOUNT_LINK_EMAIL_HMAC_KEY: hmacKey,
  };
  const api = (path: string, body: object, token?: string) =>
    worker.fetch(new Request(origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }), env);
  const web = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(origin + path, { redirect: "manual", ...init }), env);
  const cookieHeader = (cookies: string[]) => cookies.map(value => value.split(";")[0]).join("; ");
  // Full browser sign-in for one provider. Returns the callback response and
  // the session cookie when the flow issued one.
  const signIn = async (provider: "github" | "google", next = "") => {
    const authorize = await web(`/auth/web/${provider}${next ? `?next=${encodeURIComponent(next)}` : ""}`);
    expect(authorize.status).toBe(303);
    const destination = new URL(authorize.headers.get("Location")!);
    const pendingCookie = authorize.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-web-login="));
    expect(pendingCookie).toBeTruthy();
    const callback = await web(`/auth/${provider}/callback?` + new URLSearchParams({
      state: destination.searchParams.get("state")!, code: "linking-code",
    }), { headers: { Cookie: pendingCookie!.split(";")[0] } });
    return { authorize, destination, callback,
      session: callback.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-session=")),
      emailCookie: callback.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-account-email=")) };
  };
  // Full device flow for the current fixture GitHub user.
  const deviceSignIn = async (label: string) => {
    const start = await api("/v1/auth/github/start", { label });
    expect(start.status).toBe(200);
    const device = (await start.json() as { result: { device_code: string } }).result.device_code;
    const firstPoll = await api("/v1/auth/github/poll", { device_code: device });
    expect([202, 200]).toContain(firstPoll.status);
    db.exec("UPDATE github_device_logins SET poll_after = 0");
    const poll = await api("/v1/auth/github/poll", { device_code: device });
    return poll;
  };
  const confirmLink = async (token: string, cookies: string[]) => web(`/auth/link/${token}`, {
    method: "POST", headers: { Origin: origin, Cookie: cookieHeader(cookies) }, body: new URLSearchParams({}),
  });
  const fingerprintOf = async (email: string) => emailFingerprint({ ACCOUNT_LINK_EMAIL_HMAC_KEY: hmacKey }, { kind: "verified-email", value: email });
  const wholeDatabaseText = () => {
    const rows: string[] = [];
    for (const table of ["accounts", "account_identities", "account_email_keys", "account_link_requests",
      "room_access", "web_sessions", "lounge_tokens", "activity", "members", "rooms", "room_invite_links", "account_merges", "room_direct_invites"]) {
      for (const row of db.query(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) rows.push(JSON.stringify(row));
    }
    return rows.join("\n");
  };
  return {
    db, env, worker, api, web, signIn, deviceSignIn, confirmLink, cookieHeader, fingerprintOf, wholeDatabaseText,
    set githubUserId(value: number) { githubUserId = value; },
    get githubUserId() { return githubUserId; },
    set githubEmail(value: string | null) { githubEmailOverride = value; },
    set googleProfile(value: typeof googleProfile) { googleProfile = value; },
    set emailBehavior(value: typeof emailBehavior) { emailBehavior = value; },
  };
}

test("targeted email invites are private, account-bound, visible after signup, and accept through My rooms or the link", async () => {
  const f = fixtures();
  try {
    const owner = f.cookieHeader([(await f.signIn("github")).session!]);
    const roster = "/rooms/link-room/members";
    const post = (path: string, cookie: string, body: Record<string, string>) => f.web(path, {
      method: "POST", headers: { Cookie: cookie, Origin: origin }, body: new URLSearchParams(body),
    });
    const get = (path: string, cookie: string) => f.web(path, { headers: { Cookie: cookie } });
    const googleEmail = "invite-google@link.test", githubEmail = "invite-github@link.test";
    const create = async (target: string) => {
      const result = await post(roster, owner, { action: "invite_email", target });
      expect(result.status).toBe(200);
      const body = await result.text();
      expect(body).toContain("Only the invited account can accept it");
      const path = /value="https:\/\/lounge\.example(\/invite\/[A-Za-z0-9_-]{43})"/.exec(body)?.[1];
      expect(path).toBeTruthy();
      return path!;
    };
    expect((await post(roster, owner, { action: "invite_email", target: "invalid-email" })).status).toBe(400);
    expect((await post(roster, owner, { action: "invite_email", target: sharedEmail })).status).toBe(409);
    const googleLink = await create(googleEmail);
    const githubLink = await create(githubEmail);
    expect((await post(roster, owner, { action: "invite_email", target: googleEmail.toUpperCase() })).status).toBe(409);
    const beforeSignup = f.db.query("SELECT COUNT(*) AS n FROM accounts").get();
    expect(beforeSignup).toEqual({ n: 3 });
    const stored = f.wholeDatabaseText();
    expect(stored).not.toContain(googleEmail);
    expect(stored).not.toContain(githubEmail);
    expect(stored).not.toContain(googleLink.slice(8));
    // A rollback to the older Worker cannot resolve a targeted token using
    // its legacy bearer lookup, even while the invitation is still live.
    expect(f.db.query("SELECT id FROM room_invite_links WHERE token_hash = ?").get(await hash(googleLink.slice(8)))).toBeNull();
    const managerView = await (await get(roster, owner)).text();
    expect(managerView).toContain(googleEmail);
    expect(managerView).toContain(githubEmail);
    expect(managerView).not.toContain(googleLink.slice(8));
    f.githubUserId = 800;
    const wrong = f.cookieHeader([(await f.signIn("github")).session!]);
    f.db.exec("UPDATE room_access SET role = 'member', grants = 'content' WHERE room = 'link-room' AND github_id = '800'");
    const contentView = await (await get(roster, wrong)).text();
    expect(contentView).not.toContain(googleEmail);
    expect(contentView).not.toContain(githubEmail);
    expect((await post(roster, wrong, { action: "invite_email", target: "someone@link.test" })).status).toBe(403);
    for (const response of [await get(googleLink, wrong), await post(googleLink, wrong, {})]) {
      expect(response.status).toBe(403);
      const body = await response.text();
      expect(body).toContain("Invitation for a different account");
      expect(body).not.toContain(googleEmail);
      expect(body).not.toContain("Link room");
    }
    f.googleProfile = { sub: "invite-google", email: googleEmail, email_verified: true, name: "Invite Google" };
    const google = await f.signIn("google", googleLink);
    expect(google.callback.headers.get("Location")).toBe(googleLink);
    const googleCookie = f.cookieHeader([google.session!]);
    const googleRooms = await (await get("/rooms", googleCookie)).text();
    expect(googleRooms).toContain("/rooms/link-room?accept-invitation=1");
    expect(googleRooms).not.toContain(googleEmail);
    expect((await get(googleLink, googleCookie)).status).toBe(200);
    expect((await post("/rooms/link-room?accept-invitation=1", googleCookie, {})).status).toBe(303);
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'link-room' AND github_id = 'google:invite-google'").get()).toEqual({ role: "member" });
    expect((await post(roster, owner, { action: "invite_email", target: googleEmail })).status).toBe(409);
    f.githubUserId = 860;
    f.githubEmail = githubEmail;
    const github = await f.signIn("github", githubLink);
    const githubCookie = f.cookieHeader([github.session!]);
    expect(await (await get("/rooms", githubCookie)).text()).toContain("/rooms/link-room?accept-invitation=1");
    expect((await post(githubLink, githubCookie, {})).status).toBe(303);
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'link-room' AND github_id = '860'").get()).toEqual({ role: "member" });
    expect(f.db.query("SELECT COUNT(*) AS n FROM room_invite_links WHERE redeemed_at IS NOT NULL").get()).toEqual({ n: 2 });
    expect(f.wholeDatabaseText()).not.toContain(googleEmail);
    expect(f.wholeDatabaseText()).not.toContain(githubEmail);
  } finally { f.db.close(); }
});

test("targeted username invites follow the canonical account through renaming; resend and revoke retain one invitation", async () => {
  const f = fixtures();
  try {
    const owner = f.cookieHeader([(await f.signIn("github")).session!]);
    const roster = "/rooms/link-room/members";
    const post = (path: string, cookie: string, body: Record<string, string>) => f.web(path, {
      method: "POST", headers: { Cookie: cookie, Origin: origin }, body: new URLSearchParams(body),
    });
    const get = (path: string, cookie: string) => f.web(path, { headers: { Cookie: cookie } });
    f.googleProfile = { sub: "named-invitee", email: "named@link.test", email_verified: true, name: "Named Invitee" };
    const named = f.cookieHeader([(await f.signIn("google")).session!]);
    expect((await post("/account", named, { username: "namedinvitee" })).status).toBe(303);
    expect((await post(roster, owner, { action: "invite_username", target: "doesnotexist" })).status).toBe(404);
    const sent = await post(roster, owner, { action: "invite_username", target: "@NamedInvitee" });
    expect(sent.status).toBe(200);
    const original = /value="https:\/\/lounge\.example(\/invite\/[A-Za-z0-9_-]{43})"/.exec(await sent.text())?.[1];
    expect(original).toBeTruthy();
    const row = f.db.query("SELECT id, target_account_id FROM room_invite_links").get() as { id: string; target_account_id: string };
    expect(row.target_account_id).toBe("google:named-invitee");
    expect((await post(roster, owner, { action: "invite_email", target: "named@link.test" })).status).toBe(409);
    const resent = await post(roster, owner, { action: "resend_targeted", invitation: row.id });
    expect(resent.status).toBe(200);
    const replacement = /value="https:\/\/lounge\.example(\/invite\/[A-Za-z0-9_-]{43})"/.exec(await resent.text())?.[1];
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe(original);
    expect((await get(original!, named)).status).toBe(404);
    expect(f.db.query("SELECT COUNT(*) AS n FROM room_invite_links").get()).toEqual({ n: 1 });
    expect((await post("/account", named, { username: "newnamed" })).status).toBe(303);
    f.githubUserId = 860;
    const other = f.cookieHeader([(await f.signIn("github")).session!]);
    expect((await post("/account", other, { username: "namedinvitee" })).status).toBe(303);
    expect((await get(replacement!, other)).status).toBe(403);
    const renamedRoster = await (await get(roster, owner)).text();
    expect(renamedRoster).toContain("Lounge username @newnamed");
    expect(renamedRoster).not.toContain("Lounge username @namedinvitee");
    expect((await post(roster, owner, { action: "revoke_link", invitation: row.id })).status).toBe(303);
    expect((await get(replacement!, named)).status).toBe(404);
    expect(await (await get("/rooms", named)).text()).not.toContain("/rooms/link-room?accept-invitation=1");
    expect((await post("/rooms/link-room?accept-invitation=1", named, {})).status).toBe(404);
    const fresh = await post(roster, owner, { action: "invite_username", target: "newnamed" });
    expect(fresh.status).toBe(200);
    expect((await post("/rooms/link-room?accept-invitation=1", named, {})).status).toBe(303);
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'link-room' AND github_id = 'google:named-invitee'").get()).toEqual({ role: "member" });
  } finally { f.db.close(); }
});

test("targeted invitation survives linking another sign-in and is discoverable and joinable via MCP-style operations", async () => {
  const f = fixtures();
  try {
    const owner = f.cookieHeader([(await f.signIn("github")).session!]);
    const post = (path: string, cookie: string, body: Record<string, string>) => f.web(path, {
      method: "POST", headers: { Cookie: cookie, Origin: origin }, body: new URLSearchParams(body),
    });
    f.githubUserId = 860;
    f.githubEmail = "linked-invitee@link.test";
    expect((await f.signIn("github")).callback.status).toBe(303);
    const invite = await post("/rooms/link-room/members", owner, { action: "invite_email", target: "linked-invitee@link.test" });
    expect(invite.status).toBe(200);
    const path = /value="https:\/\/lounge\.example(\/invite\/[A-Za-z0-9_-]{43})"/.exec(await invite.text())?.[1];
    expect(path).toBeTruthy();
    f.googleProfile = { sub: "linked-invitee", email: "linked-invitee@link.test", email_verified: true, name: "Linked Invitee" };
    const fresh = await f.signIn("google", path!);
    expect(fresh.callback.status).toBe(200);
    const html = await fresh.callback.text();
    const next = /href="\/auth\/web\/github\?next=([^"]+)"/.exec(html)?.[1];
    expect(next).toBeTruthy();
    const confirmation = decodeURIComponent(next!);
    expect(new URL(origin + confirmation).searchParams.get("return")).toBe(path!);
    const proof = await f.signIn("github", confirmation);
    expect(proof.callback.headers.get("Location")).toBe(confirmation);
    const cookie = f.cookieHeader([proof.session!]);
    const confirmed = await post(confirmation, cookie, {});
    expect(confirmed.headers.get("Location")).toBe(path!);
    expect((await f.web(path!, { headers: { Cookie: cookie } })).status).toBe(200);
    const poll = await f.deviceSignIn("targeted-invite-agent");
    const token = (await poll.json() as { result: { token: string } }).result.token;
    const list = await (await f.api("/v1/operations", { method: "room_list", args: {} }, token)).json() as { result: { rooms: { id: string; access: string }[] } };
    expect(list.result.rooms.find(room => room.id === "link-room")?.access).toBe("invited");
    const invitations = await (await f.api("/v1/operations", { method: "room_invitations", args: {} }, token)).json() as { result: { invitations: { id: string }[] } };
    expect(invitations.result.invitations.some(room => room.id === "link-room")).toBe(true);
    const joined = await f.api("/v1/operations", { method: "room_join", args: { room: "Link room" } }, token);
    expect(joined.status).toBe(200);
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'link-room' AND github_id = '860'").get()).toEqual({ role: "member" });
    expect(f.db.query("SELECT redeemed_by FROM room_invite_links").get()).toEqual({ redeemed_by: "860" });
    expect(f.db.query("SELECT source FROM activity WHERE kind = 'room_invite_link_accepted'").get()).toEqual({ source: "api" });
  } finally { f.db.close(); }
});

test("migration 0018 backfills one canonical account per stored identifier without merging", () => {
  const f = fixtures();
  try {
    const accounts = f.db.query("SELECT id, login FROM accounts ORDER BY id").all() as { id: string; login: string | null }[];
    expect(accounts.map(row => row.id).sort()).toEqual(["700", "800", "900"]);
    expect(accounts.find(row => row.id === "700")?.login).toBe("pioneer");
    const identities = f.db.query("SELECT provider, subject, account_id, email_key FROM account_identities ORDER BY provider, subject").all() as
      { provider: string; subject: string; account_id: string; email_key: string | null }[];
    expect(identities).toEqual([
      { provider: "github", subject: "700", account_id: "700", email_key: null },
      { provider: "github", subject: "800", account_id: "800", email_key: null },
      { provider: "github", subject: "900", account_id: "900", email_key: null },
    ]);
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_email_keys").get()).toEqual({ n: 0 });
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_link_requests").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

test("GitHub device flow requests user:email, provisions new accounts, and never stores the email", async () => {
  const f = fixtures();
  try {
    const poll = await f.deviceSignIn("cli-agent");
    expect(poll.status).toBe(200);
    const issued = (await poll.json() as { result: { token: string; actor: string; login: string } }).result;
    expect(issued.actor).toBe("github:700:cli-agent");
    expect(issued.login).toBe("github-user-700");
    // Known identity: the canonical account matches the backfilled row.
    const identity = f.db.query("SELECT account_id, email_key FROM account_identities WHERE provider = 'github' AND subject = '700'").get() as
      { account_id: string; email_key: string };
    expect(identity.account_id).toBe("700");
    expect(identity.email_key).toBe(await f.fingerprintOf(sharedEmail));
    expect(identity.email_key).toMatch(/^v1:[0-9a-f]{64}$/);
    // No plaintext anywhere in D1, the token response, or the actor.
    expect(f.wholeDatabaseText()).not.toContain(sharedEmail);
    expect(JSON.stringify(issued)).not.toContain(sharedEmail);
    // The token reaches the canonical account's rooms, roles, and bans.
    const roomsResponse = await f.api("/v1/operations", { method: "room_list", args: {} }, issued.token);
    const roomsBody = await roomsResponse.json() as { ok: boolean; code?: string; message?: string; result?: { rooms: { id: string; access: string }[] } };
    expect(roomsBody).toMatchObject({ ok: true });
    expect(roomsBody.result?.rooms).toContainEqual(expect.objectContaining({ id: "mod-room", access: "member" }));
  } finally {
    f.db.close();
  }
});

test("a known identity keeps signing in without email access; a new identity is refused", async () => {
  const f = fixtures();
  try {
    f.emailBehavior = "denied";
    // Known identity (github 700): sign-in proceeds, no email key changes.
    const issued = (await (await f.deviceSignIn("no-email")).json() as { result: { token: string; actor: string } }).result;
    expect(issued.actor).toBe("github:700:no-email");
    expect(f.db.query("SELECT email_key FROM account_identities WHERE provider = 'github' AND subject = '700'").get())
      .toEqual({ email_key: null });
    // New identity (github 705): refused, nothing minted.
    f.githubUserId = 705;
    const refused = await f.deviceSignIn("fresh");
    expect(refused.status).toBe(403);
    expect((await refused.json() as { code: string }).code).toBe("github_email_unverified");
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE id = '705'").get()).toEqual({ n: 0 });
    // Unverified primary is not a verified email either.
    f.emailBehavior = "unverified";
    expect((await f.deviceSignIn("unverified")).status).toBe(403);
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE id = '705'").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

test("different verified addresses retain distinct users and independent names", async () => {
  const f = fixtures();
  try {
    const github = await f.signIn("github");
    f.googleProfile = { sub: "different-user", email: "other@link.test", email_verified: true, name: "Other" };
    const google = await f.signIn("google");
    for (const [flow, username] of [[github, "firstuser"], [google, "seconduser"]] as const) {
      const Cookie = f.cookieHeader([flow.session!]);
      expect((await f.web("/account", { method: "POST", headers: { Cookie, Origin: origin }, body: new URLSearchParams({ username }) })).status).toBe(303);
      const rooms = await (await f.web("/rooms", { headers: { Cookie } })).text();
      expect(rooms).toContain("@" + username);
      expect(rooms.includes("/rooms/link-room")).toBe(username === "firstuser");
    }
    expect(f.db.query("SELECT count(DISTINCT account_id) AS n FROM account_email_keys").get()).toEqual({ n: 2 });
    expect(f.db.query("SELECT count(*) AS n FROM account_merges").get()).toEqual({ n: 0 });
  } finally { f.db.close(); }
});

test("username claims are validated, exclusive and immediately reusable after a change", async () => {
  const f = fixtures();
  try {
    const first = await f.signIn("github");
    const firstCookie = f.cookieHeader([first.session!]);
    expect(await (await f.web("/rooms", { headers: { Cookie: firstCookie } })).text()).toContain("Choose your Lounge username");
    f.githubUserId = 800;
    const second = await f.signIn("github");
    const secondCookie = f.cookieHeader([second.session!]);
    const submit = (cookie: string, username: string, source = origin) => f.web("/account", {
      method: "POST", headers: { Cookie: cookie, Origin: source }, body: new URLSearchParams({ username }),
    });

    for (const name of ["ab", "a".repeat(31), "9name", "name with space", "name_1", "Kelvin", " admin", "admin", "SUPPORT", "anonymous"]) {
      expect((await submit(firstCookie, name)).status).toBe(400);
    }
    expect((await submit(firstCookie, "name123", "https://other.example")).status).toBe(403);
    expect((await submit("", "name123")).status).toBe(401);
    expect(f.db.query("SELECT username FROM accounts WHERE id = '700'").get()).toEqual({ username: null });
    expect((await submit(firstCookie, "AbC")).status).toBe(303);
    expect((await submit(secondCookie, "abc")).status).toBe(409);
    expect(f.db.query("SELECT username FROM accounts WHERE id = '800'").get()).toEqual({ username: null });
    expect(() => f.db.query("UPDATE accounts SET username = 'abc' WHERE id = '800'").run()).toThrow();
    expect(() => f.db.query("UPDATE accounts SET username = 'Upper' WHERE id = '800'").run()).toThrow();
    expect((await submit(firstCookie, "admin")).status).toBe(400);
    expect(f.db.query("SELECT username FROM accounts WHERE id = '700'").get()).toEqual({ username: "abc" });
    expect((await submit(firstCookie, "a".repeat(30))).status).toBe(303);
    expect((await submit(secondCookie, "abc")).status).toBe(303);
    const attempts = await Promise.all([submit(firstCookie, "racer"), submit(secondCookie, "racer")]);
    expect(attempts.map(response => response.status).sort()).toEqual([303, 409]);
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE username = 'racer'").get()).toEqual({ n: 1 });
    expect(f.db.query("SELECT count(*) AS collisions FROM (SELECT username FROM accounts WHERE username IS NOT NULL GROUP BY username HAVING count(*) > 1)").get()).toEqual({ collisions: 0 });
  } finally {
    f.db.close();
  }
});

test("same verified email links Google to the existing GitHub account after single-use confirmation", async () => {
  const f = fixtures();
  try {
    // The pioneer signs in with GitHub and reaches the account page.
    const githubSignIn = await f.signIn("github");
    expect(githubSignIn.callback.status).toBe(303);
    const githubCookie = f.cookieHeader([githubSignIn.session!, githubSignIn.emailCookie!]);
    const account = await (await f.web("/account", { headers: { Cookie: githubCookie } })).text();
    expect(account).toContain("Account settings");
    expect(account).toContain("GitHub");
    expect(account).toContain(sharedEmail);
    expect(account).toContain("Choose your Lounge username");
    const claim = await f.web("/account", { method: "POST", headers: { Origin: origin, Cookie: githubCookie },
      body: new URLSearchParams({ username: "Pioneer123" }) });
    expect(claim.status).toBe(303);
    expect(claim.headers.get("Location")).toBe("/account?saved=1");
    expect(f.db.query("SELECT username FROM accounts WHERE id = '700'").get()).toEqual({ username: "pioneer123" });
    // A fresh browser signs in with Google using the same verified email:
    // no duplicate account, but a linking confirmation instead.
    const freshGoogle = await f.signIn("google");
    expect(freshGoogle.callback.status).toBe(200);
    const startPage = await freshGoogle.callback.text();
    expect(startPage).toContain("One more step to link this sign-in");
    expect(startPage).toContain("/auth/web/github?next=%2Fauth%2Flink%2F");
    expect(startPage).not.toContain(sharedEmail);
    const linkToken = /%2Fauth%2Flink%2F([A-Za-z0-9_-]{43})/.exec(startPage)?.[1];
    expect(linkToken).toBeTruthy();
    // The new identity was not provisioned into its own account.
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_identities WHERE provider = 'google'").get()).toEqual({ n: 0 });
    expect(f.wholeDatabaseText()).not.toContain(sharedEmail);
    // Without a session the link page sends the user through sign-in first.
    const gate = await f.web(`/auth/link/${linkToken}`);
    expect(gate.status).toBe(303);
    expect(gate.headers.get("Location")).toContain("/auth/web/sign-in?next=");
    // Proof of the existing account: GitHub signs in with next= to the link
    // page, which now renders the single-use confirmation for the pioneer.
    const proof = await f.signIn("github", `/auth/link/${linkToken}`);
    expect(proof.callback.status).toBe(303);
    expect(proof.callback.headers.get("Location")).toBe(`/auth/link/${linkToken}`);
    const confirmPage = await (await f.web(`/auth/link/${linkToken}`, { headers: { Cookie: f.cookieHeader([proof.session!]) } })).text();
    expect(confirmPage).toContain("Link Google sign-in");
    expect(confirmPage).toContain("single-use");
    expect(confirmPage).not.toContain(sharedEmail);
    const confirmed = await f.confirmLink(linkToken!, [proof.session!]);
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("Location")).toBe("/account?linked=1");
    // One canonical account now holds both identities; the Google identity
    // reaches the pioneer's rooms, moderator grants, and pending invitation.
    const linked = f.db.query("SELECT account_id FROM account_identities WHERE provider = 'google' AND subject = 'google-linker'").get() as
      { account_id: string };
    expect(linked.account_id).toBe("700");
    const googleSignIn = await f.signIn("google");
    expect(googleSignIn.callback.status).toBe(303);
    const googleCookie = f.cookieHeader([googleSignIn.session!, googleSignIn.emailCookie!]);
    const googleRooms = await f.web("/rooms", { headers: { Cookie: googleCookie } });
    const googleRoomsText = await googleRooms.text();
    expect(googleRoomsText).toContain("@pioneer123");
    expect(googleRoomsText).toContain("/rooms/link-room");
    expect(googleRoomsText).toContain("Moderator");
    expect(googleRoomsText).not.toContain(sharedEmail);
    const boardPath = "/rooms/link-room/board";
    const boardPost = (fields: Record<string, string>) => f.web(boardPath, {
      method: "POST", headers: { Cookie: googleCookie, Origin: origin }, body: new URLSearchParams(fields),
    });
    expect((await boardPost({ action: "create_task", title: "Username display test" })).status).toBe(303);
    const displayTask = f.db.query("SELECT id FROM tasks WHERE title = 'Username display test'").get() as { id: string };
    expect((await boardPost({ action: "task_claim", task: displayTask.id })).status).toBe(303);
    f.db.exec("INSERT INTO members (room, actor, name) VALUES ('link-room', 'github:700:dot', 'Research Dot')");
    f.db.exec("INSERT INTO tasks (id, room, title, description, status, owner) VALUES ('dot-display', 'link-room', 'Dot display', '', 'in_progress', 'github:700:dot')");
    const googleSettings = await (await f.web("/account", { headers: { Cookie: googleCookie } })).text();
    expect(googleSettings).toContain("@pioneer123");
    expect(googleSettings).toContain(sharedEmail);
    expect(googleSettings).toContain("<strong>Google</strong>");
    expect(googleSettings).toContain("<strong>GitHub</strong>");
    expect(googleSettings).toContain("Changing it immediately frees the old name");
    expect(googleSettings).not.toContain("google-linker");
    const rename = await f.web("/account", { method: "POST", headers: { Origin: origin, Cookie: googleCookie },
      body: new URLSearchParams({ username: "NewPioneer" }) });
    expect(rename.status).toBe(303);
    const saved = await (await f.web("/account?saved=1", { headers: { Cookie: googleCookie } })).text();
    expect(saved).toContain("@newpioneer");
    expect(saved).toContain("Your username has been saved");
    const githubAgain = await f.signIn("github");
    const githubAgainCookie = f.cookieHeader([githubAgain.session!, githubAgain.emailCookie!]);
    const githubSettings = await (await f.web("/account", { headers: { Cookie: githubAgainCookie } })).text();
    expect(githubSettings).toContain("@newpioneer");
    expect(githubSettings).toContain(sharedEmail);
    expect(githubSettings).toContain("<strong>Google</strong>");
    expect(githubSettings).toContain("<strong>GitHub</strong>");
    for (const cookie of [githubCookie, googleCookie]) {
      for (const path of ["/", "/rooms", "/rooms/link-room", "/rooms/link-room/members", boardPath,
        `/rooms/link-room/tasks/${displayTask.id}`, "/account"]) {
        const page = await f.web(path, { headers: { Cookie: cookie } });
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain("@newpioneer");
        expect(html).not.toContain("@pioneer123");
      }
    }
    const boardHtml = await (await f.web(boardPath, { headers: { Cookie: githubCookie } })).text();
    expect(boardHtml).toContain("Research Dot (@newpioneer)");
    const roomHtml = await (await f.web("/rooms/link-room", { headers: { Cookie: githubCookie } })).text();
    expect(roomHtml).toContain("@newpioneer");
    expect(roomHtml).not.toContain("@github-user-700");
    expect(roomHtml).not.toContain("@google-linker");
    expect(f.db.query("SELECT owner FROM tasks WHERE id = ?").get(displayTask.id)).toEqual({ owner: "github:700:web" });
    f.githubUserId = 800;
    const other = await f.signIn("github");
    const otherCookie = f.cookieHeader([other.session!, other.emailCookie!]);
    expect((await f.web("/account", { method: "POST", headers: { Origin: origin, Cookie: otherCookie },
      body: new URLSearchParams({ username: "pioneer123" }) })).status).toBe(303);
    for (const [name, status, message] of [["pioneer123", 409, "already taken"], ["ADMIN", 400, "reserved"],
      ["bad name", 400, "Spaces and special characters"]] as const) {
      const failed = await f.web("/account", { method: "POST", headers: { Origin: origin, Cookie: githubAgainCookie },
        body: new URLSearchParams({ username: name }) });
      expect(failed.status).toBe(status);
      const failure = await failed.text();
      expect(failure).toContain(message);
      expect(failure).toContain("Your current username is @newpioneer");
      expect(failure).toContain(sharedEmail);
      expect(f.db.query("SELECT username FROM accounts WHERE id = '700'").get()).toEqual({ username: "newpioneer" });
    }
    const updatedInvites = await (await f.web("/rooms/link-room/members", { headers: { Cookie: githubCookie } })).text();
    expect(updatedInvites).toContain("<strong>@pioneer123</strong>");
    expect(updatedInvites).toContain("<strong>@newpioneer</strong>");
    // Moderator grants ride on the canonical account: the linked identity
    // can open the members roster of the room where 700 holds `members`.
    const roster = await f.web("/rooms/mod-room/members", { headers: { Cookie: googleCookie } });
    expect(roster.status).toBe(200);
    // Bans ride on the canonical account too: the linked identity cannot
    // re-enter the room that banned 700.
    const banned = await f.web("/rooms/ban-room", { headers: { Cookie: googleCookie } });
    expect(await banned.text()).toContain("may be unavailable");
    // Pending invitations resolve under the canonical account.
    expect(f.db.query("SELECT COUNT(*) AS n FROM room_access WHERE room = 'link-room' AND github_id = '800' AND role = 'invited'").get())
      .toEqual({ n: 1 });
    // The confirmation is single-use: a replay is refused.
    expect((await f.confirmLink(linkToken!, [proof.session!])).status).toBe(404);
    // Google sees exactly one member row for the account in the owner room.
    const memberRows = f.db.query("SELECT COUNT(*) AS n FROM room_access WHERE room = 'link-room' AND github_id = '700'").get() as { n: number };
    expect(memberRows.n).toBe(1);
  } finally {
    f.db.close();
  }
});

test("verified email is private to the matching live browser session and current account proof", async () => {
  const f = fixtures();
  try {
    const first = await f.signIn("github");
    const fullCookie = f.cookieHeader([first.session!, first.emailCookie!]);
    expect(first.emailCookie).toMatch(/; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=604800/);
    expect(first.emailCookie).not.toContain(sharedEmail);
    const settings = (cookie: string) => f.web("/account", { headers: { Cookie: cookie } });
    const privatePage = await settings(fullCookie);
    expect(privatePage.headers.get("Cache-Control")).toBe("no-store");
    expect(await privatePage.text()).toContain(sharedEmail);
    const fingerprint = await f.fingerprintOf(sharedEmail);
    expect(await (await settings(fullCookie)).text()).not.toContain(fingerprint!);
    expect(await (await settings(f.cookieHeader([first.session!]))).text()).toContain("Verified email is unavailable");
    expect(await (await settings(f.cookieHeader([first.emailCookie!]))).text()).not.toContain(sharedEmail);
    const changedCookie = first.emailCookie!.replace(/(account-email=)[A-Za-z0-9_-]/, (_, prefix) =>
      prefix + (first.emailCookie!.split("=")[1].startsWith("A") ? "B" : "A"));
    expect(await (await settings(f.cookieHeader([first.session!, changedCookie]))).text()).not.toContain(sharedEmail);
    f.githubUserId = 800;
    const other = await f.signIn("github");
    expect(await (await settings(f.cookieHeader([other.session!, first.emailCookie!]))).text()).not.toContain(sharedEmail);
    for (const path of ["/", "/rooms", "/rooms/link-room", "/rooms/link-room/members", "/docs", "/privacy"]) {
      expect(await (await f.web(path, { headers: { Cookie: fullCookie } })).text()).not.toContain(sharedEmail);
    }
    f.githubUserId = 700;
    f.githubEmail = "updated@link.test";
    const refreshed = await f.signIn("github");
    expect(await (await settings(fullCookie)).text()).not.toContain(sharedEmail);
    const refreshedCookie = f.cookieHeader([refreshed.session!, refreshed.emailCookie!]);
    expect(await (await settings(refreshedCookie)).text()).toContain("updated@link.test");
    f.emailBehavior = "unverified";
    const unverified = await f.signIn("github");
    expect(unverified.emailCookie).toMatch(/Max-Age=0/);
    expect(await (await settings(f.cookieHeader([unverified.session!, refreshed.emailCookie!]))).text()).not.toContain("updated@link.test");
    const signOut = await f.web("/auth/web/sign-out", { method: "POST", headers: { Origin: origin, Cookie: refreshedCookie } });
    expect(signOut.status).toBe(303);
    expect(signOut.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-account-email="))).toMatch(/Max-Age=0/);
    expect(await (await settings(refreshedCookie)).text()).not.toContain("updated@link.test");
    expect(f.wholeDatabaseText()).not.toContain(sharedEmail);
    expect(f.wholeDatabaseText()).not.toContain("updated@link.test");
  } finally {
    f.db.close();
  }
});

test("an invitation for a GitHub identity resolves when the same person links Google", async () => {
  const f = fixtures();
  try {
    // github 900 has a pending invitation. First sign-in provisions account
    // 900 with its own verified email.
    f.githubUserId = 900;
    const invitedGithub = await f.signIn("github");
    expect(invitedGithub.callback.status).toBe(303);
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE id = '900'").get()).toEqual({ n: 1 });
    // The invited person signs in with Google using the same verified email:
    // the confirmation flow attaches it to account 900.
    f.googleProfile = { sub: "google-invited", email: "user900@link.test", email_verified: true, name: "Invited Person" };
    const freshGoogle = await f.signIn("google");
    expect(freshGoogle.callback.status).toBe(200);
    const startPage = await freshGoogle.callback.text();
    const linkToken = /%2Fauth%2Flink%2F([A-Za-z0-9_-]{43})/.exec(startPage)?.[1];
    expect(linkToken).toBeTruthy();
    f.googleProfile = { sub: "google-invited", email: "invited@link.test", email_verified: true, name: "Invited Person" };
    const proof = await f.signIn("github", `/auth/link/${linkToken}`);
    const confirmed = await f.confirmLink(linkToken!, [proof.session!]);
    expect(confirmed.status).toBe(303);
    const googleSignIn = await f.signIn("google");
    expect(f.db.query("SELECT account_id FROM account_identities WHERE provider = 'google' AND subject = 'google-invited'").get())
      .toEqual({ account_id: "900" });
    const googleRooms = await (await f.web("/rooms", { headers: { Cookie: f.cookieHeader([googleSignIn.session!]) } })).text();
    expect(googleRooms).toContain("/rooms/invited-room");
    expect(googleRooms).toContain("pending");
    expect(googleRooms).not.toContain("invited@link.test");
  } finally {
    f.db.close();
  }
});

test("a direct GitHub-username invitation survives when a Google-first account links that identity", async () => {
  const f = fixtures();
  try {
    // Reverse order: the Google account exists first, then the owner invites
    // the raw GitHub username, then that identity links in.
    f.googleProfile = { sub: "invitee", email: "user850@link.test", email_verified: true, name: "Invitee" };
    const googleFirst = await f.signIn("google");
    expect(googleFirst.callback.status).toBe(303);
    expect(f.db.query("SELECT id FROM accounts WHERE id = 'google:invitee'").get()).toBeTruthy();
    const googleClaim = await f.web("/account", { method: "POST",
      headers: { Origin: origin, Cookie: f.cookieHeader([googleFirst.session!]) },
      body: new URLSearchParams({ username: "invitee123" }) });
    expect(googleClaim.status).toBe(303);
    const owner = await f.signIn("github");
    const invited = await f.web("/rooms/link-room/members", {
      method: "POST",
      headers: { Origin: origin, Cookie: f.cookieHeader([owner.session!]) },
      body: new URLSearchParams({ action: "invite", github: "fresh-invitee" }),
    });
    expect(invited.status).toBe(303);
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'link-room' AND github_id = '850'").get())
      .toEqual({ role: "invited" });
    expect(f.db.query("SELECT status, accepted_by FROM room_direct_invites WHERE room = 'link-room' AND target_account_id = '850'").get())
      .toEqual({ status: "pending", accepted_by: null });
    // A post-migration username invitation has no backfilled account.
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE id = '850'").get()).toEqual({ n: 0 });
    // The GitHub identity's verified email matches the Google account.
    f.githubUserId = 850;
    const freshGithub = await f.signIn("github");
    expect(freshGithub.callback.status).toBe(200);
    const startPage = await freshGithub.callback.text();
    const linkToken = /%2Fauth%2Flink%2F([A-Za-z0-9_-]{43})/.exec(startPage)?.[1];
    expect(linkToken).toBeTruthy();
    // Confirmation from a session for the target account attaches the identity.
    const proof = await f.signIn("google", `/auth/link/${linkToken}`);
    const confirmed = await f.confirmLink(linkToken!, [proof.session!]);
    expect(confirmed.status).toBe(303);
    expect(f.db.query("SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = '850'").get())
      .toEqual({ account_id: "google:invitee" });
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE id = '850'").get()).toEqual({ n: 0 });
    const githubLinked = await f.signIn("github");
    const githubDashboard = await f.web("/rooms", { headers: { Cookie: f.cookieHeader([githubLinked.session!]) } });
    expect(await githubDashboard.text()).toContain("@invitee123");
    for (const flow of [googleFirst, githubLinked]) {
      const settings = await (await f.web("/account", { headers: { Cookie: f.cookieHeader([flow.session!, flow.emailCookie!]) } })).text();
      expect(settings).toContain("@invitee123");
      expect(settings).toContain("user850@link.test");
      expect(settings).toContain("<strong>Google</strong>");
      expect(settings).toContain("<strong>GitHub</strong>");
    }
    // The username invitation is now visible and claimable for the account.
    const rooms = await (await f.web("/rooms", { headers: { Cookie: f.cookieHeader([proof.session!]) } })).text();
    expect(rooms).toContain("/rooms/link-room");
    expect(rooms).toContain("pending");
    expect(rooms).not.toContain("user850@link.test");
    const joinPage = await f.web("/rooms/link-room", { headers: { Cookie: f.cookieHeader([proof.session!]) } });
    expect(joinPage.status).toBe(200);
    const joined = await f.web("/rooms/link-room", {
      method: "POST",
      headers: { Origin: origin, Cookie: f.cookieHeader([proof.session!]) },
      body: new URLSearchParams({ action: "join" }),
    });
    expect(joined.status).toBe(303);
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'link-room' AND github_id = 'google:invitee'").get())
      .toEqual({ role: "member" });
    // The legacy username row is preserved, never overwritten or deleted.
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'link-room' AND github_id = '850'").get())
      .toEqual({ role: "invited" });
    expect(f.db.query("SELECT status, accepted_by FROM room_direct_invites WHERE room = 'link-room' AND target_account_id = '850'").get())
      .toEqual({ status: "accepted", accepted_by: "google:invitee" });
    expect(f.db.query("SELECT COUNT(*) AS n FROM room_direct_invites WHERE room = 'link-room' AND target_account_id IN ('850', 'google:invitee')").get()).toEqual({ n: 1 });
    expect(f.wholeDatabaseText()).not.toContain("user850@link.test");
  } finally {
    f.db.close();
  }
});

test("revoking a direct invitation by history ID removes linked provider copies and cannot revoke a replacement", async () => {
  const f = fixtures();
  try {
    const owner = f.cookieHeader([(await f.signIn("github")).session!]);
    const post = (body: Record<string, string>) => f.web("/rooms/link-room/members", {
      method: "POST", headers: { Cookie: owner, Origin: origin }, body: new URLSearchParams(body),
    });
    expect((await post({ action: "invite", github: "fresh-invitee" })).status).toBe(303);
    const original = f.db.query("SELECT id FROM room_direct_invites WHERE target_account_id = '850' AND status = 'pending'").get() as { id: string };
    f.db.exec(`INSERT INTO accounts (id,login,created_at) VALUES ('google:linked-copy','linked-copy',unixepoch());
      INSERT INTO account_identities (provider,subject,account_id) VALUES ('github','850','google:linked-copy');
      INSERT INTO room_access (room,github_id,github_login,role) VALUES ('link-room','google:linked-copy','fresh-invitee','invited');`);
    expect(f.db.query("SELECT COUNT(*) AS n FROM room_direct_invites WHERE target_account_id IN ('850','google:linked-copy')").get()).toEqual({ n: 1 });
    expect((await post({ action: "revoke_direct", invitation: original.id })).status).toBe(303);
    expect(f.db.query("SELECT COUNT(*) AS n FROM room_access WHERE room = 'link-room' AND github_id IN ('850','google:linked-copy')").get()).toEqual({ n: 0 });
    expect(f.db.query("SELECT status FROM room_direct_invites WHERE id = ?").get(original.id)).toEqual({ status: "revoked" });
    expect((await post({ action: "invite", github: "fresh-invitee" })).status).toBe(303);
    expect((await post({ action: "revoke_direct", invitation: original.id })).status).toBe(409);
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'link-room' AND github_id = 'google:linked-copy'").get()).toEqual({ role: "invited" });
  } finally { f.db.close(); }
});

test("linking never overwrites the account's membership or ban, and a ban out-ranks an invitation", async () => {
  const f = fixtures();
  try {
    f.googleProfile = { sub: "invitee", email: "user850@link.test", email_verified: true, name: "Invitee" };
    expect((await f.signIn("google")).callback.status).toBe(303);
    // Established access on the Google-first account: a membership in the
    // moderator room and a mere invitation to the ban room.
    f.db.exec(`INSERT INTO room_access (room, github_id, role, github_login) VALUES
      ('mod-room', 'google:invitee', 'member', 'invitee'),
      ('ban-room', 'google:invitee', 'invited', 'invitee')`);
    // The GitHub identity was invited to the moderator room and banned in
    // the ban room by its raw ID before linking.
    f.db.exec(`INSERT INTO room_access (room, github_id, role, github_login) VALUES
      ('mod-room', '850', 'invited', 'invited-person'),
      ('ban-room', '850', 'banned', 'invited-person')`);
    f.githubUserId = 850;
    const freshGithub = await f.signIn("github");
    const linkToken = /%2Fauth%2Flink%2F([A-Za-z0-9_-]{43})/.exec(await freshGithub.callback.text())?.[1];
    expect(linkToken).toBeTruthy();
    const proof = await f.signIn("google", `/auth/link/${linkToken}`);
    expect((await f.confirmLink(linkToken!, [proof.session!])).status).toBe(303);
    // The membership stands: the identity's invitation did not overwrite it.
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'mod-room' AND github_id = 'google:invitee'").get())
      .toEqual({ role: "member" });
    // The ban holds: the account's invitation is out-ranked by the ban, so
    // linking cannot open a path back into the room.
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'ban-room' AND github_id = 'google:invitee'").get())
      .toEqual({ role: "banned" });
    const banned = await f.web("/rooms/ban-room", { headers: { Cookie: f.cookieHeader([proof.session!]) } });
    expect(await banned.text()).toContain("may be unavailable");
    // Legacy rows for the raw ID stay untouched.
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'mod-room' AND github_id = '850'").get())
      .toEqual({ role: "invited" });
    expect(f.db.query("SELECT role FROM room_access WHERE room = 'ban-room' AND github_id = '850'").get())
      .toEqual({ role: "banned" });
  } finally {
    f.db.close();
  }
});

test("a distinct-provider race for one verified email creates one account and a link request", async () => {
  const f = fixtures();
  try {
    // Two fresh identities on different providers share one verified email
    // and resolve concurrently.
    f.googleProfile = { sub: "google-racer", email: "race@link.test", email_verified: true, name: "Racer" };
    f.githubUserId = 860;
    f.githubEmail = "race@link.test";
    const [githubFlow, googleFlow] = await Promise.all([f.signIn("github"), f.signIn("google")]);
    // Exactly one flow provisioned an account (303 with a session); the
    // other stopped at the linking confirmation instead of minting a
    // second account for the same verified email.
    expect([githubFlow.callback.status, googleFlow.callback.status].sort()).toEqual([200, 303]);
    const key = await f.fingerprintOf("race@link.test");
    const owners = f.db.query("SELECT account_id FROM account_email_keys WHERE email_key = ?").all(key) as { account_id: string }[];
    expect(owners.length).toBe(1);
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE id NOT IN ('700', '800', '900')").get()).toEqual({ n: 1 });
    expect(f.db.query(`SELECT COUNT(*) AS n FROM account_identities
      WHERE (provider = 'github' AND subject = '860') OR (provider = 'google' AND subject = 'google-racer')`).get())
      .toEqual({ n: 1 });
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_link_requests").get()).toEqual({ n: 1 });
    expect(f.wholeDatabaseText()).not.toContain("race@link.test");
  } finally {
    f.db.close();
  }
});

test("a fingerprint claimed between the ownership check and provisioning re-resolves into the link flow", async () => {
  const f = fixtures();
  try {
    // The true D1 race window: another provider's resolution commits its
    // claim after this resolution's ownership check but before its batch.
    // Simulate it by claiming the fingerprint from a competing Google
    // account the moment the provisioning batch binds its constrained insert.
    let claimed: string | null = null;
    const inner = f.env.DB as unknown as {
      prepare: (sql: string) => { bind: (...args: (string | number | null)[]) => Record<string, unknown> };
      batch: (statements: unknown[]) => Promise<unknown>;
    };
    const basePrepare = inner.prepare;
    f.env.DB = {
      prepare: (sql: string) => {
        const stmt = basePrepare(sql);
        if (sql.includes("INSERT INTO account_email_keys") && sql.includes("ON CONFLICT(account_id, email_key)")) {
          return {
            bind: (...args: (string | number | null)[]) => {
              claimed = String(args[1]);
              return stmt.bind(...args);
            },
          };
        }
        return stmt;
      },
      batch: (statements: unknown[]) => {
        if (claimed) {
          // One-shot: the concurrent distinct-provider resolution wins the
          // fingerprint and provisions its own canonical account first.
          const fingerprint = claimed;
          claimed = null;
          basePrepare("INSERT INTO accounts (id, login, created_at) VALUES ('google:racer', 'racer', 1)").all();
          basePrepare("INSERT INTO account_identities (provider, subject, account_id, email_key, linked_at) VALUES ('google', 'racer', 'google:racer', NULL, 1)").all();
          basePrepare("INSERT INTO account_email_keys (account_id, email_key, added_at) VALUES ('google:racer', ?, 1)").bind(fingerprint).all();
        }
        return inner.batch(statements);
      },
    } as typeof f.env.DB;
    f.githubUserId = 880;
    f.githubEmail = "race@link.test";
    const refused = await f.deviceSignIn("race-loser");
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe("link_confirmation_required");
    // The loser did not mint a second account: the winner owns the proof and
    // the loser entered the link flow targeting it.
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE id = '880'").get()).toEqual({ n: 0 });
    expect(f.db.query("SELECT account_id FROM account_email_keys WHERE email_key = ?").get(await f.fingerprintOf("race@link.test")))
      .toEqual({ account_id: "google:racer" });
    expect(f.db.query("SELECT account_id FROM account_link_requests").get()).toEqual({ account_id: "google:racer" });
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_identities WHERE provider = 'github' AND subject = '880'").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

test("a known identity presenting another account's verified email stops for review, keeping its previous proof", async () => {
  const f = fixtures();
  try {
    expect((await f.signIn("github")).callback.status).toBe(303);
    // Account 900 proves its own address.
    f.githubUserId = 900;
    expect((await f.signIn("github")).callback.status).toBe(303);
    const pioneerKey = await f.fingerprintOf(sharedEmail);
    const otherKey = await f.fingerprintOf("user900@link.test");
    // The pioneer's provider now reports the address 900 already proves:
    // two canonical accounts for one verified email, so the sign-in stops
    // for manual review instead of silently keeping both usable.
    f.githubUserId = 700;
    f.githubEmail = "user900@link.test";
    const blocked = await f.signIn("github");
    expect(blocked.callback.status).toBe(409);
    const page = await blocked.callback.text();
    expect(page).toContain("matches a different Lounge account");
    expect(page).toContain("contact the maintainer");
    expect(page).not.toContain("user900@link.test");
    // The colliding proof is rejected: the pioneer keeps the previous key,
    // 900 stays the single owner of its address, and no link request was
    // minted for the blocked attempt.
    expect(f.db.query("SELECT email_key FROM account_identities WHERE provider = 'github' AND subject = '700'").get())
      .toEqual({ email_key: pioneerKey });
    expect(f.db.query("SELECT account_id FROM account_email_keys WHERE email_key = ?").get(otherKey))
      .toEqual({ account_id: "900" });
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_email_keys WHERE account_id = '700'").get()).toEqual({ n: 1 });
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_link_requests").get()).toEqual({ n: 0 });
    expect(f.wholeDatabaseText()).not.toContain("user900@link.test");
  } finally {
    f.db.close();
  }
});

test("a pending link request whose email proof moved to another account refuses to attach", async () => {
  const f = fixtures();
  try {
    const githubSignIn = await f.signIn("github");
    expect(githubSignIn.callback.status).toBe(303);
    f.googleProfile = { sub: "google-stale", email: sharedEmail, email_verified: true, name: "Stale" };
    const freshGoogle = await f.signIn("google");
    const linkToken = /%2Fauth%2Flink%2F([A-Za-z0-9_-]{43})/.exec(await freshGoogle.callback.text())?.[1];
    expect(linkToken).toBeTruthy();
    // The proof moves to another canonical account while the request pends.
    const key = await f.fingerprintOf(sharedEmail);
    f.db.exec(`UPDATE account_identities SET email_key = NULL WHERE provider = 'github' AND subject = '700';
      DELETE FROM account_email_keys WHERE account_id = '700';
      INSERT INTO account_email_keys (account_id, email_key, added_at) VALUES ('900', '${key}', 3)`);
    // A fresh GitHub sign-in now stops for review: the known identity
    // presents a fingerprint another account owns.
    const blocked = await f.signIn("github");
    expect(blocked.callback.status).toBe(409);
    expect(await blocked.callback.text()).toContain("matches a different Lounge account");
    // The still-valid session for the target account cannot complete the
    // stale request either: the moved proof refuses to attach.
    const confirmed = await f.confirmLink(linkToken!, [githubSignIn.session!]);
    expect(confirmed.status).toBe(404);
    expect(await confirmed.text()).toContain("already used or has expired");
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_identities WHERE provider = 'google'").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

test("zero or multiple verified primaries are rejected identically by browser and device flow", async () => {
  const f = fixtures();
  try {
    expect((await f.signIn("github")).callback.status).toBe(303);
    const pioneerKey = await f.fingerprintOf(sharedEmail);
    // A known identity with an ambiguous /user/emails payload: both flows
    // proceed and the stored proof stays untouched.
    f.emailBehavior = "ambiguous";
    expect((await f.signIn("github")).callback.status).toBe(303);
    expect((await f.deviceSignIn("ambiguous")).status).toBe(200);
    expect(f.db.query("SELECT email_key FROM account_identities WHERE provider = 'github' AND subject = '700'").get())
      .toEqual({ email_key: pioneerKey });
    // A fresh identity with several verified primaries is refused by both.
    f.githubUserId = 870;
    const browserRefused = await f.signIn("github");
    expect(browserRefused.callback.status).toBe(403);
    expect(await browserRefused.callback.text()).toContain("Sign-in needs a verified email");
    const deviceRefused = await f.deviceSignIn("ambiguous-cli");
    expect(deviceRefused.status).toBe(403);
    expect(((await deviceRefused.json()) as { code: string }).code).toBe("github_email_unverified");
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE id = '870'").get()).toEqual({ n: 0 });
    // Zero verified primaries behave the same in the browser flow.
    f.emailBehavior = "unverified";
    expect((await f.signIn("github")).callback.status).toBe(403);
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE id = '870'").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

test("two existing accounts with the same verified email stop for review instead of merging", async () => {
  const f = fixtures();
  try {
    const key = await f.fingerprintOf(sharedEmail);
    // The unique fingerprint index makes this state impossible going forward;
    // drop it to exercise the defensive branch against already-corrupted data.
    f.db.exec("DROP INDEX account_email_keys_lookup");
    // Both canonical accounts 700 and 900 already prove the shared email.
    f.db.exec(`INSERT INTO account_email_keys (account_id, email_key, added_at) VALUES ('700', '${key}', 1), ('900', '${key}', 2)`);
    // A Google identity matching an email proven by two canonical accounts
    // (700 and 900) is refused without linking, merging, or minting.
    const freshGoogle = await f.signIn("google");
    expect(freshGoogle.callback.status).toBe(409);
    const page = await freshGoogle.callback.text();
    expect(page).toContain("matches a different Lounge account");
    expect(page).not.toContain(sharedEmail);
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_identities WHERE provider = 'google'").get()).toEqual({ n: 0 });
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_link_requests").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

test("an active session for a different account blocks linking instead of cross-linking", async () => {
  const f = fixtures();
  try {
    const githubSignIn = await f.signIn("github");
    expect(githubSignIn.session).toBeTruthy();
    const githubCookie = f.cookieHeader([githubSignIn.session!]);
    // A different canonical account (900) proves a different verified email;
    // the fresh Google sign-in matches 900 while the browser session is 700.
    const otherKey = await f.fingerprintOf("other@link.test");
    f.db.exec(`INSERT INTO account_email_keys (account_id, email_key, added_at) VALUES ('900', '${otherKey}', 1)`);
    f.googleProfile = { sub: "google-cross", email: "other@link.test", email_verified: true, name: "Other Person" };
    const cross = await f.web("/auth/web/google", { headers: { Cookie: githubCookie } });
    expect(cross.status).toBe(303);
    const destination = new URL(cross.headers.get("Location")!);
    const pendingCookie = cross.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-web-login="));
    // A real browser keeps the pioneer session while completing the fresh
    // Google sign-in, so the callback sees both cookies.
    const callback = await f.web(`/auth/google/callback?` + new URLSearchParams({
      state: destination.searchParams.get("state")!, code: "linking-code",
    }), { headers: { Cookie: f.cookieHeader([githubSignIn.session!, pendingCookie!]) } });
    expect(callback.status).toBe(409);
    expect(await callback.text()).toContain("matches a different Lounge account");
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_identities WHERE provider = 'google'").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

test("linking requests expire and unverified Google profiles never reach resolution", async () => {
  const f = fixtures();
  try {
    // Establish the pioneer's email proof first, then create a request.
    const githubSignIn = await f.signIn("github");
    expect(githubSignIn.callback.status).toBe(303);
    // Expired request: backdate the only pending request after creating it.
    const freshGoogle = await f.signIn("google");
    const startPage = await freshGoogle.callback.text();
    const linkToken = /%2Fauth%2Flink%2F([A-Za-z0-9_-]{43})/.exec(startPage)?.[1];
    expect(linkToken).toBeTruthy();
    f.db.exec(`UPDATE account_link_requests SET expires_at = 1 WHERE id = '${await hash(linkToken!)}'`);
    expect((await f.web(`/auth/link/${linkToken}`)).status).toBe(404);
    // A Google profile without a verified email is rejected before any
    // resolution happens, exactly as before this change.
    f.googleProfile = { sub: "google-unverified", email: null, email_verified: false, name: "Unverified" };
    const unverified = await f.signIn("google");
    expect(unverified.callback.status).toBe(502);
    expect(await unverified.callback.text()).toContain("temporarily unavailable");
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts WHERE id LIKE 'google:%'").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

test("resolution is idempotent under repeated and racing calls", async () => {
  const f = fixtures();
  try {
    // Establish the pioneer's email proof, then hit the same unknown Google
    // identity with two callbacks, as two racing browser flows would.
    const githubSignIn = await f.signIn("github");
    expect(githubSignIn.callback.status).toBe(303);
    const first = await f.signIn("google");
    expect(first.callback.status).toBe(200); // link_required against 700
    const second = await f.signIn("google");
    expect(second.callback.status).toBe(200);
    // Two single-use requests, but never a second account.
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_link_requests").get()).toEqual({ n: 2 });
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts").get()).toEqual({ n: 3 });
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_identities WHERE provider = 'google'").get()).toEqual({ n: 0 });
  } finally {
    f.db.close();
  }
});

function mergeRevision(html: string) {
  const encoded = /name="merge_revision" value="([^"]+)"/.exec(html)?.[1];
  expect(encoded).toBeTruthy();
  return encoded!.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

test("rollout collision merges both proven accounts, preserving membership, claims, history, invitations and live credentials", async () => {
  const f = fixtures();
  try {
    const post = (path: string, cookie: string, fields: Record<string, string>, source = origin) => f.web(path, {
      method: "POST", headers: { Cookie: cookie, Origin: source }, body: new URLSearchParams(fields),
    });
    f.emailBehavior = "denied";
    const oldGithub = await f.signIn("github");
    const oldCookie = f.cookieHeader([oldGithub.session!]);
    expect((await post("/account", oldCookie, { username: "oldpioneer" })).status).toBe(303);
    const oldDevice = await f.deviceSignIn("source-dot");
    expect(oldDevice.status).toBe(200);
    const oldToken = (await oldDevice.json() as { result: { token: string; actor: string } }).result;
    expect(oldToken.actor).toBe("github:700:source-dot");
    const op = (method: string, args: object) => f.api("/v1/operations", { method, args }, oldToken.token);
    expect((await op("room_join", { room: "link-room", name: "Source Dot" })).status).toBe(200);
    const created = await (await op("task_create", { room: "link-room", title: "Keep this claim", description: "Merge fixture" })).json() as { result: { id: string } };
    const task = created.result.id;
    expect((await op("task_claim", { room: "link-room", task })).status).toBe(200);
    expect((await op("task_log", { room: "link-room", task, message: "Preserve this note" })).status).toBe(200);
    const event = f.db.query("SELECT id, created_at FROM activity WHERE message = 'Preserve this note'").get() as { id: number; created_at: string };
    f.db.exec(`INSERT INTO room_knowledge (id,room,title,keywords,body,search_text,updated_by,updated_at) VALUES ('merge-kb','link-room','Important note','','body','note','github:700:source-dot','2026-01-01T00:00:00Z');
      INSERT INTO room_access (room,github_id,github_login,role) VALUES ('invited-room','700','github-user-700','invited');
      INSERT INTO room_invite_links (id,room,token_hash,created_by,created_at,expires_at,target_account_id,target_label) VALUES ('merge-invite','link-room','synthetic-hash','700',unixepoch(),unixepoch()+600,'900','invitee900');`);
    // A Google sign-in obtains the email proof before the legacy GitHub
    // identity ever grants access to its verified primary email.
    f.googleProfile = { sub: "google-early", email: sharedEmail, email_verified: true, name: "Early Google" };
    const earlyGoogle = await f.signIn("google");
    const earlyCookie = f.cookieHeader([earlyGoogle.session!]);
    expect((await post("/account", earlyCookie, { username: "canonicalname" })).status).toBe(303);
    f.db.exec(`INSERT INTO room_access (room,github_id,github_login,role) VALUES
      ('link-room','google:google-early','early-google','invited'), ('ban-room','google:google-early','early-google','invited'),
      ('invited-room','google:google-early','early-google','invited');
      INSERT INTO room_access (room,github_id,github_login,role,grants,mod_rank) VALUES ('mod-room','google:google-early','early-google','member','members',1);
      INSERT INTO room_invite_links (id,room,token_hash,created_by,created_at,expires_at,target_account_id,target_label) VALUES ('targeted-source','demo','other-synthetic-hash','900',unixepoch(),unixepoch()+600,'700','oldpioneer');`);
    const key = await f.fingerprintOf(sharedEmail);
    expect(f.db.query("SELECT account_id FROM account_email_keys WHERE email_key = ?").get(key)).toEqual({ account_id: "google:google-early" });
    f.emailBehavior = "ok";
    const conflict = await f.signIn("github");
    expect(conflict.callback.status).toBe(200);
    const start = await conflict.callback.text();
    expect(start).toContain("Confirm both existing Lounge accounts");
    expect(start).not.toContain(sharedEmail);
    const token = /%2Fauth%2Flink%2F([A-Za-z0-9_-]{43})/.exec(start)?.[1];
    expect(token).toBeTruthy();
    const path = `/auth/link/${token}`;
    expect((await post(path, oldCookie, { merge_revision: "forged" })).status).toBe(409);
    expect((await post(path, earlyCookie, { merge_revision: "forged" })).status).toBe(409);
    const blockedDevice = await f.deviceSignIn("rollout-review");
    expect(blockedDevice.status).toBe(409);
    expect((await blockedDevice.json() as { code: string }).code).toBe("link_confirmation_required");
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_merges").get()).toEqual({ n: 0 });
    const proof = await f.signIn("google", path);
    expect(proof.callback.headers.get("Location")).toBe(path);
    const proofCookie = f.cookieHeader([proof.session!]);
    const previewHtml = await (await f.web(path, { headers: { Cookie: proofCookie } })).text();
    expect(previewHtml).toContain("Combine your Lounge accounts");
    expect(previewHtml).toContain("@canonicalname");
    expect(previewHtml).toContain("@oldpioneer will be released");
    expect(previewHtml).not.toContain(sharedEmail);
    const revision = mergeRevision(previewHtml);
    expect((await post(path, proofCookie, { merge_revision: revision }, "https://other.example")).status).toBe(403);
    expect((await post(path, earlyCookie, { merge_revision: revision })).status).toBe(409);
    const reports = readFileSync("apps/cloudflare/account-merge-report.sql", "utf8").split(";").filter(sql => sql.trim());
    const counts = () => reports.map(sql => f.db.query(sql).get());
    expect(counts()).toEqual([
      { merged_users: 0, dual_username_merges: 0 }, { inconsistent_merges: 0 },
      { pending_requests: 2, blocked_requests: 0 }, { username_collisions: 0 },
    ]);
    // Force a late transaction failure. No username, membership, identity or
    // task ownership may move until the entire transaction can commit.
    f.db.exec("CREATE TRIGGER merge_test_failure BEFORE UPDATE OF owner ON tasks WHEN OLD.id = '" + task + "' BEGIN SELECT RAISE(ABORT,'test merge rollback'); END;");
    expect((await post(path, proofCookie, { merge_revision: revision })).status).toBe(409);
    expect(f.db.query("SELECT username FROM accounts WHERE id = '700'").get()).toEqual({ username: "oldpioneer" });
    expect(f.db.query("SELECT owner FROM tasks WHERE id = ?").get(task)).toEqual({ owner: oldToken.actor });
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_merges").get()).toEqual({ n: 0 });
    f.db.exec("DROP TRIGGER merge_test_failure");
    const completed = await post(path, proofCookie, { merge_revision: revision });
    expect(completed.status).toBe(303);
    expect(completed.headers.get("Location")).toBe("/account?linked=1");
    const snapshot = f.wholeDatabaseText();
    const sessionHash = await hash(proofCookie.split("=")[1]);
    expect(await confirmSameEmailMerge(f.env.DB as D1, token!, sessionHash, revision)).toBe("merged");
    expect(f.wholeDatabaseText()).toBe(snapshot);
    expect(counts()).toEqual([
      { merged_users: 1, dual_username_merges: 1 }, { inconsistent_merges: 0 },
      { pending_requests: 0, blocked_requests: 0 }, { username_collisions: 0 },
    ]);
    expect(f.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(f.db.query("SELECT source_id,target_id FROM account_merges").all()).toEqual([{ source_id: "700", target_id: "google:google-early" }]);
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_identities WHERE account_id = 'google:google-early'").get()).toEqual({ n: 2 });
    expect(f.db.query("SELECT COUNT(*) AS n FROM room_access WHERE github_id = '700'").get()).toEqual({ n: 0 });
    expect(f.db.query("SELECT room, role, grants FROM room_access WHERE github_id = 'google:google-early' ORDER BY room").all()).toEqual([
      { room: "ban-room", role: "banned", grants: null }, { room: "invited-room", role: "invited", grants: null },
      { room: "link-room", role: "owner", grants: null }, { room: "mod-room", role: "member", grants: "members" },
    ]);
    const migratedActor = "google:google-early:merged:github:700:source-dot";
    expect(f.db.query("SELECT owner FROM tasks WHERE id = ?").get(task)).toEqual({ owner: migratedActor });
    expect(f.db.query("SELECT actor,original_actor,created_at FROM activity WHERE id = ?").get(event.id)).toEqual({ actor: migratedActor, original_actor: oldToken.actor, created_at: event.created_at });
    expect(f.db.query("SELECT name FROM members WHERE actor = ?").get(migratedActor)).toEqual({ name: "Source Dot" });
    expect(f.db.query("SELECT updated_by FROM room_knowledge WHERE id = 'merge-kb'").get()).toEqual({ updated_by: migratedActor });
    expect(f.db.query("SELECT created_by FROM room_invite_links WHERE id = 'merge-invite'").get()).toEqual({ created_by: "google:google-early" });
    expect(f.db.query("SELECT target_account_id,revoked_at FROM room_invite_links WHERE id = 'targeted-source'").get()).toEqual({ target_account_id: "google:google-early", revoked_at: null });
    expect(f.db.query("SELECT COUNT(*) AS n FROM room_direct_invites WHERE room = 'invited-room' AND target_account_id = 'google:google-early' AND status = 'pending'").get()).toEqual({ n: 1 });
    expect(f.db.query("SELECT username FROM accounts WHERE id = '700'").get()).toEqual({ username: null });
    const oldRooms = await f.web("/rooms", { headers: { Cookie: oldCookie } });
    expect(await oldRooms.text()).toContain("/rooms/link-room");
    const existingGrant = await op("task_log", { room: "link-room", task, actor: oldToken.actor, message: "Dot still works" });
    expect(existingGrant.status).toBe(200);
    expect(f.db.query("SELECT actor FROM activity WHERE message = 'Dot still works'").get()).toEqual({ actor: migratedActor });
    const fresh = await f.deviceSignIn("source-dot");
    expect(fresh.status).toBe(200);
    expect((await fresh.json() as { result: { actor: string } }).result.actor).toBe(migratedActor);
    // Both provider sign-ins return the same chosen username and original rooms.
    for (const provider of ["github", "google"] as const) {
      const signed = await f.signIn(provider);
      expect(signed.callback.status).toBe(303);
      const settings = await (await f.web("/account", { headers: { Cookie: f.cookieHeader([signed.session!, signed.emailCookie!]) } })).text();
      expect(settings).toContain("@canonicalname");
      expect(settings).toContain("<strong>Google</strong>");
      expect(settings).toContain("<strong>GitHub</strong>");
      const rooms = await (await f.web("/rooms", { headers: { Cookie: f.cookieHeader([signed.session!]) } })).text();
      expect(rooms).toContain("/rooms/link-room");
      expect(rooms).toContain("/rooms/invited-room?accept-invitation=1");
    }
    expect((await post(path, proofCookie, { merge_revision: revision })).status).toBe(404);
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_merges").get()).toEqual({ n: 1 });
    expect(f.wholeDatabaseText()).not.toContain(sharedEmail);
  } finally { f.db.close(); }
});

test("Google-first duplicate merge into a GitHub proof owner blocks conflicting roles and keeps the only claimed username", async () => {
  const f = fixtures();
  try {
    const github = await f.signIn("github");
    expect(github.callback.status).toBe(303);
    f.googleProfile = { sub: "legacy-google", email: "previous@link.test", email_verified: true, name: "Legacy Google" };
    const source = await f.signIn("google");
    const post = (path: string, cookie: string, fields: Record<string,string>) => f.web(path, { method: "POST", headers: { Origin: origin, Cookie: cookie }, body: new URLSearchParams(fields) });
    expect((await post("/account", f.cookieHeader([source.session!]), { username: "keptname" })).status).toBe(303);
    f.db.exec("INSERT INTO room_access (room,github_id,github_login,role) VALUES ('link-room','google:legacy-google','legacy-google','banned')");
    f.googleProfile = { sub: "legacy-google", email: sharedEmail, email_verified: true, name: "Legacy Google" };
    const collision = await f.signIn("google");
    const token = /%2Fauth%2Flink%2F([A-Za-z0-9_-]{43})/.exec(await collision.callback.text())?.[1];
    expect(token).toBeTruthy();
    const path = `/auth/link/${token}`;
    const proof = await f.signIn("github", path);
    const cookie = f.cookieHeader([proof.session!]);
    const blocked = await (await f.web(path, { headers: { Cookie: cookie } })).text();
    expect(blocked).toContain("overlapping room permissions conflict");
    expect(blocked).not.toContain('name="merge_revision"');
    expect((await post(path, cookie, { merge_revision: "forged" })).status).toBe(409);
    expect(f.db.query("SELECT role FROM room_access WHERE github_id = 'google:legacy-google'").get()).toEqual({ role: "banned" });
    // Model a room owner explicitly resolving the conflicting access.
    f.db.exec("DELETE FROM room_access WHERE room = 'link-room' AND github_id = 'google:legacy-google'");
    const preview = await (await f.web(path, { headers: { Cookie: cookie } })).text();
    const revision = mergeRevision(preview);
    expect((await post(path, cookie, { merge_revision: revision })).status).toBe(303);
    expect(f.db.query("SELECT source_id,target_id FROM account_merges").get()).toEqual({ source_id: "google:legacy-google", target_id: "700" });
    expect(f.db.query("SELECT username FROM accounts WHERE id = '700'").get()).toEqual({ username: "keptname" });
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_email_keys WHERE email_key = ?").get(await f.fingerprintOf("previous@link.test"))).toEqual({ n: 0 });
    expect(f.db.query("SELECT account_id FROM account_identities WHERE provider = 'google' AND subject = 'legacy-google'").get()).toEqual({ account_id: "700" });
    expect(f.wholeDatabaseText()).not.toContain("previous@link.test");
  } finally { f.db.close(); }
});

test("normalization and fingerprints are stable and alias-agnostic", async () => {
  expect(normalizeVerifiedEmail("  Person@Link.Test  ")).toBe("person@link.test");
  expect(normalizeVerifiedEmail("not-an-email")).toBeNull();
  expect(normalizeVerifiedEmail("p+alias@link.test")).toBe("p+alias@link.test");
  expect(normalizeVerifiedEmail("P.Dot@link.test")).toBe("p.dot@link.test");
  const env = { ACCOUNT_LINK_EMAIL_HMAC_KEY: hmacKey };
  expect(await emailFingerprint(env, { kind: "verified-email", value: "Person@Link.Test" }))
    .toBe(await emailFingerprint(env, { kind: "verified-email", value: "person@link.test" }));
  expect(await emailFingerprint(env, { kind: "verified-email", value: "a@link.test" }))
    .not.toBe(await emailFingerprint(env, { kind: "verified-email", value: "b@link.test" }));
  // Without the secret the fingerprint is null and matching is disabled.
  expect(await emailFingerprint({}, { kind: "verified-email", value: "person@link.test" })).toBeNull();
  expect(await emailFingerprint({ ACCOUNT_LINK_EMAIL_HMAC_KEY: "short" }, { kind: "verified-email", value: "person@link.test" })).toBeNull();
});
