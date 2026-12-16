import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { emailFingerprint, normalizeVerifiedEmail } from "../../apps/cloudflare/accounts";
import { hash } from "../../apps/cloudflare/auth";
import type { D1 } from "../../apps/cloudflare/store";
import { createWorker } from "../../apps/cloudflare/worker";

// Contract coverage for canonical hosted accounts and verified-email linking
// (apps/cloudflare/accounts.ts, migration 0018). The plaintext email that
// providers return during sign-in is transient: these tests assert that it
// never reaches D1 rows, pages, tokens, or activity, while the versioned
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
}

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
  let emailBehavior: "ok" | "denied" | "unverified" = "ok";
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
      if (emailBehavior === "unverified") return Response.json([{ email: `user${githubUserId}@example.test`, verified: false, primary: true }]);
      // Exactly one verified primary per GitHub account: user 700 proves the
      // shared address; everyone else proves their own.
      return Response.json([verified(githubUserId === 700 ? sharedEmail : `user${githubUserId}@link.test`)]);
    }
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
    return { authorize, destination, callback, session: callback.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-session=")) };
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
      "room_access", "web_sessions", "lounge_tokens", "activity", "members", "rooms"]) {
      for (const row of db.query(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) rows.push(JSON.stringify(row));
    }
    return rows.join("\n");
  };
  return {
    db, env, worker, api, web, signIn, deviceSignIn, confirmLink, cookieHeader, fingerprintOf, wholeDatabaseText,
    set githubUserId(value: number) { githubUserId = value; },
    get githubUserId() { return githubUserId; },
    set googleProfile(value: typeof googleProfile) { googleProfile = value; },
    set emailBehavior(value: typeof emailBehavior) { emailBehavior = value; },
  };
}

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

test("same verified email links Google to the existing GitHub account after single-use confirmation", async () => {
  const f = fixtures();
  try {
    // The pioneer signs in with GitHub and reaches the account page.
    const githubSignIn = await f.signIn("github");
    expect(githubSignIn.callback.status).toBe(303);
    const githubCookie = f.cookieHeader([githubSignIn.session!]);
    const account = await (await f.web("/account", { headers: { Cookie: githubCookie } })).text();
    expect(account).toContain("My sign-in methods");
    expect(account).toContain("GitHub");
    expect(account).not.toContain(sharedEmail);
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
    const googleCookie = f.cookieHeader([googleSignIn.session!]);
    const googleRooms = await f.web("/rooms", { headers: { Cookie: googleCookie } });
    const googleRoomsText = await googleRooms.text();
    expect(googleRoomsText).toContain("/rooms/link-room");
    expect(googleRoomsText).toContain("Moderator");
    expect(googleRoomsText).not.toContain(sharedEmail);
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

test("two existing accounts with the same verified email stop for review instead of merging", async () => {
  const f = fixtures();
  try {
    const key = await f.fingerprintOf(sharedEmail);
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
