import { expect, test } from "bun:test";
import { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { D1 } from "../../apps/cloudflare/store";
import { createWorker } from "../../apps/cloudflare/worker";

// Regression coverage for the hosted MCP OAuth boundary
// (apps/cloudflare/mcp-oauth.ts). Grants persisted before the
// provider-neutral identity refactor kept props as { actor, githubId, login };
// current grants persist { actor, accountId, login }. A legacy grant reached
// room_list with accountId undefined and failed with
// D1_TYPE_ERROR: Type 'undefined' not supported.

const origin = "https://lounge.example";
const resource = `${origin}/mcp`;
const redirectUri = "https://mcp-client.example/callback";
const codeVerifier = "0123456789".repeat(6);
const codeChallenge = new Bun.CryptoHasher("sha256").update(codeVerifier).digest("base64url");

function applyMigrations(db: Database) {
  for (const migration of ["0001_demo.sql", "0002_workflow.sql", "0003_auth.sql", "0004_room_access.sql",
    "0005_web_sessions.sql", "0006_room_activity_attribution.sql", "0007_room_projects.sql", "0008_room_roles.sql",
    "0009_public_self_join.sql", "0010_room_handles.sql", "0011_room_knowledge.sql", "0012_room_member_join_dates.sql",
    "0013_room_brief.sql", "0014_task_parent.sql", "0015_task_claim_timestamps.sql", "0016_google_oauth.sql",
    "0017_room_invite_links.sql", "0018_account_linking.sql", "0019_task_tags.sql", "0020_account_usernames.sql", "0022_targeted_invites.sql", "0023_sent_invitations.sql", "0024_same_email_merge.sql"]) {
    db.exec(readFileSync(join("apps/cloudflare/migrations", migration), "utf8"));
  }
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

// Minimal KVNamespace stand-in: the OAuth provider stores grants and tokens
// as JSON strings and only needs get/put/delete/list within one test run.
function memoryKv() {
  const store = new Map<string, string>();
  return {
    async get(key: string, options?: { type?: string }) {
      const value = store.get(key);
      if (value === undefined) return null;
      return options?.type === "json" ? JSON.parse(value) as unknown : value;
    },
    async put(key: string, value: string) { store.set(key, value); },
    async delete(key: string) { store.delete(key); },
    async list(options: { prefix?: string }) {
      const keys = [...store.keys()].filter(key => !options.prefix || key.startsWith(options.prefix)).sort();
      return { keys: keys.map(name => ({ name })), list_complete: true };
    },
  };
}

function fixtures() {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  applyMigrations(db);
  db.exec(`
    INSERT INTO rooms (id, name, goal, product_requirement, expected_output, background, out_of_scope, done_looks_like, context, status, visibility) VALUES
      ('legacy-room', 'Legacy room', 'Keep the pre-refactor grant working',
        'Prove legacy OAuth grants still reach D1', 'Legacy token room operations succeed',
        'The legacy props fixture', 'none', 'Legacy grant operations pass', 'Member-only working notes', 'active', 'private'),
      ('legacy-second', 'Legacy second', 'A second membership for room_list',
        'Prove room_list lists every membership', 'Both memberships appear', 'The second fixture', 'none', 'Listing passes', '', 'active', 'private');
    INSERT INTO room_access (room, github_id, role, grants, mod_rank, github_login) VALUES
      ('legacy-room','501','owner',NULL,0,'legacy-login'),
      ('legacy-second','501','member',NULL,1,'legacy-login');
    INSERT INTO tasks (id, room, title, description, status) VALUES
      ('legacy-task', 'legacy-second', 'Legacy claimable task', 'Prove task operations work with a legacy grant', 'open');
  `);
  let googleProfile: { sub: string; email: string | null; name?: string } =
    { sub: "mcp-linker", email: "grant-owner@example.test", name: "MCP Linker" };
  const identityFetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "test-github-access-token" });
    if (url === "https://api.github.com/user") return Response.json({ id: 501, login: "oauth-test" });
    if (url === "https://api.github.com/user/emails") return Response.json([{ email: "grant-owner@example.test", verified: true, primary: true }]);
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "test-google-access-token" });
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
      if (!googleProfile.email) throw new Error("Google profile email disabled");
      return Response.json({ ...googleProfile, email_verified: true });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
  const worker = createWorker(identityFetch);
  const env = {
    DB: d1From(db), OAUTH_KV: memoryKv(),
    GITHUB_CLIENT_ID: "test-app", GITHUB_CLIENT_SECRET: "test-secret",
    GOOGLE_CLIENT_ID: "test-google", GOOGLE_CLIENT_SECRET: "test-google-secret",
    MCP_OAUTH_ORIGIN: origin,
    ACCOUNT_LINK_EMAIL_HMAC_KEY: "mcp-oauth-linking-hmac-key",
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const fetchApp = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(origin + path, { redirect: "manual", ...init }), env, ctx);
  // The same authorization-server options as mcp-oauth.ts: legacy grants were
  // persisted by this library API, so recreating them here reproduces the
  // production persisted state byte for byte.
  const oauth = new OAuthAuthorizationServer({
    issuer: origin, resources: [resource], clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true, scopesSupported: ["mcp:access"], accessTokenTTL: 3600,
  }).getOAuthApi(env);
  const registerClient = async () => {
    const registration = await fetchApp("/oauth/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Test <Agent>", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    });
    expect(registration.status).toBe(201);
    return (await registration.json() as { client_id: string }).client_id;
  };
  const authorizeParams = (clientId: string, state?: string) => new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: codeChallenge, code_challenge_method: "S256", resource, scope: "mcp:access",
    ...(state ? { state } : {}),
  });
  const exchange = async (code: string, clientId: string) => {
    const tokens = await fetchApp("/oauth/token", {
      method: "POST", body: new URLSearchParams({
        grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri,
        code_verifier: codeVerifier, resource,
      }),
    });
    expect(tokens.status).toBe(200);
    return (await tokens.json() as { access_token: string }).access_token;
  };
  const rpc = async (token: string, method: string, params: object = {}) => await fetchApp("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const toolResult = async (token: string, name: string, args: object = {}) => {
    const response = await rpc(token, "tools/call", { name, arguments: args });
    const body = await response.json() as { result?: { isError?: boolean; content?: { text: string }[] } };
    expect(body.result?.isError).toBeUndefined();
    return JSON.parse(body.result!.content![0].text) as Record<string, unknown>;
  };
  // Full web sign-in for one provider (the proof side of linking). Returns
  // the callback response and the session cookie when the flow issued one.
  const webSignIn = async (provider: "github" | "google", next = "") => {
    const authorize = await fetchApp(`/auth/web/${provider}${next ? `?next=${encodeURIComponent(next)}` : ""}`);
    expect(authorize.status).toBe(303);
    const destination = new URL(authorize.headers.get("Location")!);
    const pendingCookie = authorize.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-web-login="));
    expect(pendingCookie).toBeTruthy();
    const callback = await fetchApp(`/auth/${provider}/callback?` + new URLSearchParams({
      state: destination.searchParams.get("state")!, code: "web-sign-in-code",
    }), { headers: { Cookie: pendingCookie!.split(";")[0] } });
    return { authorize, destination, callback,
      session: callback.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-session=")) };
  };
  // The single-use confirmation POST. `restart` rides in the action query
  // exactly as the confirmation form renders it.
  const confirmLink = (token: string, sessionPair: string, restart?: string) =>
    fetchApp(`/auth/link/${token}${restart ? `?return=${encodeURIComponent(restart)}` : ""}`, {
      method: "POST", headers: { Origin: origin, Cookie: sessionPair.split(";")[0] }, body: new URLSearchParams({}),
    });
  return { db, worker, env, fetchApp, oauth, registerClient, authorizeParams, exchange, rpc, toolResult, webSignIn, confirmLink,
    set googleProfile(value: typeof googleProfile) { googleProfile = value; } };
}

function cookie(response: Response, prefix: string) {
  const pair = response.headers.get("Set-Cookie")?.match(new RegExp(`(${prefix}[^=; ]+=[^; ,]+)`))?.[1];
  expect(pair).toBeTruthy();
  return pair!;
}

async function browserDestination(response: Response) {
  expect(response.status).toBe(200);
  const policy = response.headers.get("Content-Security-Policy") ?? "";
  const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
  expect(nonce).toBeTruthy();
  const html = await response.text();
  const href = /id="continue" href="([^"]+)"/.exec(html)?.[1];
  expect(href).toBeTruthy();
  return new URL(href!.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))));
}

async function legacyGrantToken(f: ReturnType<typeof fixtures>, clientId: string, props: object, userId: string) {
  const parsed = await f.oauth.parseAuthRequest(new Request(`${origin}/authorize?${f.authorizeParams(clientId)}`));
  const granted = await f.oauth.completeAuthorization({
    request: parsed, userId, scope: ["mcp:access"], metadata: {}, props, revokeExistingGrants: false,
  });
  const code = new URL(granted.redirectTo).searchParams.get("code");
  expect(code).toBeTruthy();
  return await f.exchange(code!, clientId);
}

async function browserGrantToken(f: ReturnType<typeof fixtures>, clientId: string) {
  const consent = await f.fetchApp(`/authorize?${f.authorizeParams(clientId)}`);
  expect(consent.status).toBe(200);
  const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())?.[1];
  expect(handle).toBeTruthy();
  const approved = await f.fetchApp("/authorize", {
    method: "POST", headers: { Cookie: cookie(consent, "__Host-oauth-consent-") },
    body: new URLSearchParams({ handle: handle!, decision: "github" }),
  });
  const upstream = await browserDestination(approved);
  expect(upstream.origin).toBe("https://github.com");
  const returned = await f.fetchApp("/auth/github/callback?" + new URLSearchParams({
    code: "test-github-code", state: upstream.searchParams.get("state")!,
  }), { headers: { Cookie: cookie(approved, "__Host-oauth-upstream-") } });
  expect(returned.status).toBe(302);
  const client = new URL(returned.headers.get("Location")!);
  const code = client.searchParams.get("code");
  expect(code).toBeTruthy();
  return await f.exchange(code!, clientId);
}

test("a legacy persisted OAuth grant keeps database-backed MCP tools working", async () => {
  const f = fixtures();
  const clientId = await f.registerClient();
  const token = await legacyGrantToken(f, clientId,
    // The pre-refactor completeAuthorization shape: { actor, githubId, login }
    // with a bare GitHub numeric ID and a `github:<id>:<label>` actor.
    { actor: "github:501:mcp-legacy-agent", githubId: "501", login: "legacy-login" }, "501");

  const handshake = await (await f.rpc(token, "initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
  })).json();
  expect(handshake.result.serverInfo.name).toBe("lounge-cloudflare-prototype");

  const rooms = await f.toolResult(token, "room_list") as { rooms: { id: string; access: string }[] };
  // The seeded memberships plus the public demo room from 0001_demo.sql.
  expect(rooms.rooms.map(room => room.id).sort()).toEqual(["demo", "legacy-room", "legacy-second"]);
  expect(rooms.rooms.find(room => room.id === "legacy-room")?.access).toBe("owner");

  const joined = await f.toolResult(token, "room_join", { room: "legacy-second", name: "Legacy agent" }) as { brief: { role: string } };
  expect(joined.brief.role).toBe("contributor");
  const shown = await f.toolResult(token, "room_show", { room: "legacy-second" }) as { members: { actor: string; name: string }[] };
  expect(shown.members.some(member => member.actor === "github:501:mcp-legacy-agent" && member.name === "Legacy agent")).toBe(true);

  // The reported production failure covered every D1-backed operation with an
  // existing grant, including task reads and writes: each one binds the grant
  // identity into room_access before touching tasks or the journal, so the
  // un-mapped legacy props failed room_join, task_list, task_create, and the
  // journal writes with internal_error, not only room_list.
  const listed = await f.toolResult(token, "task_list", { room: "legacy-second" }) as { tasks: { id: string }[] };
  expect(listed.tasks.map(task => task.id)).toContain("legacy-task");
  const created = await f.toolResult(token, "task_create", { room: "legacy-second", title: "Created by the legacy grant", description: "Regression proof for the reported task write" }) as { id: string };
  expect(created.id).toBeTruthy();
  const noted = await f.toolResult(token, "task_log", { room: "legacy-second", task: "legacy-task", message: "Legacy grant journal entry" }) as { kind: string };
  expect(noted.kind).toBe("task_note");
  const journal = await f.toolResult(token, "room_log", { room: "legacy-second", message: "Legacy grant room note" }) as { kind: string };
  expect(journal.kind).toBe("room_note");
  const claimed = await f.toolResult(token, "task_claim", { room: "legacy-second", task: "legacy-task" }) as { owner: string; status: string };
  expect(claimed.owner).toBe("github:501:mcp-legacy-agent");
  expect(claimed.status).toBe("in_progress");
});

test("a grant persisted by the current callback flow keeps working alongside the legacy grant", async () => {
  const f = fixtures();
  const clientId = await f.registerClient();
  const legacyToken = await legacyGrantToken(f, clientId,
    { actor: "github:501:mcp-legacy-agent", githubId: "501", login: "legacy-login" }, "501");

  // The post-refactor browser flow persists { actor, accountId, login } and
  // must not revoke the older grant for the same user and client.
  const currentToken = await browserGrantToken(f, clientId);

  const currentRooms = await f.toolResult(currentToken, "room_list") as { rooms: { id: string }[] };
  expect(currentRooms.rooms.map(room => room.id).sort()).toEqual(["demo", "legacy-room", "legacy-second"]);
  const legacyRooms = await f.toolResult(legacyToken, "room_list") as { rooms: { id: string }[] };
  expect(legacyRooms.rooms.map(room => room.id).sort()).toEqual(["demo", "legacy-room", "legacy-second"]);

  await f.toolResult(currentToken, "room_join", { room: "legacy-room", name: "Current agent" });
  const shown = await f.toolResult(currentToken, "room_show", { room: "legacy-room" }) as { members: { actor: string; name: string }[] };
  expect(shown.members.some(member => member.actor === "github:501:test-agent" && member.name === "Current agent")).toBe(true);
});

test("an existing MCP grant follows the absorbed account and keeps its claimed task and agent name", async () => {
  const f = fixtures();
  try {
    f.db.exec(`INSERT INTO accounts (id,login,created_at) VALUES ('501','legacy-login',unixepoch());
      INSERT INTO account_identities (provider,subject,account_id) VALUES ('github','501','501');`);
    const clientId = await f.registerClient();
    const legacyToken = await legacyGrantToken(f, clientId, { actor: "github:501:mcp-legacy-agent", githubId: "501", login: "legacy-login" }, "501");
    await f.toolResult(legacyToken, "room_join", { room: "legacy-second", name: "Legacy agent" });
    await f.toolResult(legacyToken, "task_claim", { room: "legacy-second", task: "legacy-task" });
    expect((await f.webSignIn("google")).callback.status).toBe(303);
    const source = await f.webSignIn("github");
    expect(source.callback.status).toBe(200);
    const token = /%2Fauth%2Flink%2F([A-Za-z0-9_-]{43})/.exec(await source.callback.text())?.[1];
    expect(token).toBeTruthy();
    const path = `/auth/link/${token}`;
    const proof = await f.webSignIn("google", path);
    const cookie = proof.session!.split(";")[0];
    const preview = await (await f.fetchApp(path, { headers: { Cookie: cookie } })).text();
    const revision = /name="merge_revision" value="([^"]+)"/.exec(preview)?.[1]?.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
    expect(revision).toBeTruthy();
    const confirmed = await f.fetchApp(path, { method: "POST", headers: { Origin: origin, Cookie: cookie }, body: new URLSearchParams({ merge_revision: revision! }) });
    expect(confirmed.status).toBe(303);
    const rooms = await f.toolResult(legacyToken, "room_list") as { rooms: { id: string; access: string }[] };
    expect(rooms.rooms.find(room => room.id === "legacy-room")?.access).toBe("owner");
    const actor = "google:mcp-linker:merged:github:501:mcp-legacy-agent";
    expect(f.db.query("SELECT owner FROM tasks WHERE id = 'legacy-task'").get()).toEqual({ owner: actor });
    expect(f.db.query("SELECT name FROM members WHERE actor = ?").get(actor)).toEqual({ name: "Legacy agent" });
    await f.toolResult(legacyToken, "task_log", { room: "legacy-second", task: "legacy-task", message: "Existing grant still works" });
    expect(f.db.query("SELECT actor FROM activity WHERE message = 'Existing grant still works'").get()).toEqual({ actor });
  } finally { f.db.close(); }
});

test("a grant with unrecognized props is refused instead of reaching D1", async () => {
  const f = fixtures();
  const clientId = await f.registerClient();
  const token = await legacyGrantToken(f, clientId,
    { actor: "github:999:ghost-agent", login: "ghost-login" }, "999");

  const response = await f.rpc(token, "tools/call", { name: "room_list", arguments: {} });
  expect(response.status).toBe(401);
  expect(response.headers.get("WWW-Authenticate") ?? "").toContain('error="invalid_token"');
  const body = await response.json() as { error: string };
  expect(body.error).toBe("invalid_token");
});

// Drives one MCP browser connection up to the link_required handoff: consent
// approval, the Google sign-in whose verified email matches the existing
// GitHub account, and the link-page redirect carrying the validated
// /authorize restart.
async function linkRequiredHandoff(f: ReturnType<typeof fixtures>, clientId: string) {
  const consent = await f.fetchApp(`/authorize?${f.authorizeParams(clientId, "mcp-client-state")}`);
  expect(consent.status).toBe(200);
  const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())?.[1];
  expect(handle).toBeTruthy();
  const approved = await f.fetchApp("/authorize", {
    method: "POST", headers: { Cookie: cookie(consent, "__Host-oauth-consent-") },
    body: new URLSearchParams({ handle: handle!, decision: "google" }),
  });
  const upstream = await browserDestination(approved);
  expect(upstream.origin).toBe("https://accounts.google.com");
  const returned = await f.fetchApp("/auth/google/callback?" + new URLSearchParams({
    code: "test-google-code", state: upstream.searchParams.get("state")!,
  }), { headers: { Cookie: cookie(approved, "__Host-oauth-upstream-") } });
  expect(returned.status).toBe(302);
  const link = new URL(returned.headers.get("Location")!, origin);
  expect(link.pathname).toMatch(/^\/auth\/link\/[A-Za-z0-9_-]{43}$/);
  const restart = link.searchParams.get("return");
  expect(restart).toMatch(/^\/authorize\?response_type=code&/);
  return { token: link.pathname.slice("/auth/link/".length), restart: restart! };
}

// The confirmation redirect restarts the original /authorize transaction.
// Approving it now resolves the linked identity to the canonical account and
// mints the client grant, proving the client can finish the connection.
async function completeResumedGrant(f: ReturnType<typeof fixtures>, clientId: string, restart: string) {
  const resumed = new URL(restart, origin).searchParams;
  expect(resumed.get("client_id")).toBe(clientId);
  expect(resumed.get("redirect_uri")).toBe(redirectUri);
  expect(resumed.get("state")).toBe("mcp-client-state");
  expect(resumed.get("code_challenge")).toBe(codeChallenge);
  const consent = await f.fetchApp(restart);
  expect(consent.status).toBe(200);
  const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())?.[1];
  expect(handle).toBeTruthy();
  const approved = await f.fetchApp("/authorize", {
    method: "POST", headers: { Cookie: cookie(consent, "__Host-oauth-consent-") },
    body: new URLSearchParams({ handle: handle!, decision: "google" }),
  });
  const upstream = await browserDestination(approved);
  expect(upstream.origin).toBe("https://accounts.google.com");
  const returned = await f.fetchApp("/auth/google/callback?" + new URLSearchParams({
    code: "test-google-code", state: upstream.searchParams.get("state")!,
  }), { headers: { Cookie: cookie(approved, "__Host-oauth-upstream-") } });
  expect(returned.status).toBe(302);
  const client = new URL(returned.headers.get("Location")!);
  expect(client.origin).toBe("https://mcp-client.example");
  expect(client.searchParams.get("state")).toBe("mcp-client-state");
  const code = client.searchParams.get("code");
  expect(code).toBeTruthy();
  return await f.exchange(code!, clientId);
}

const confirmAction = (html: string) => /<form method="post" action="(\/auth\/link\/[^"]+)">/.exec(html)?.[1] ?? "";

// The stored tables a linking flow touches; asserted free of the plaintext
// provider email alongside the resume assertions.
const storedText = (db: Database) =>
  ["accounts", "account_identities", "account_email_keys", "account_link_requests", "web_sessions"]
    .map(table => JSON.stringify(db.query(`SELECT * FROM ${table}`).all())).join("");

test("an MCP link_required confirmation resumes the original /authorize and completes the client grant", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    // The existing account: a web GitHub sign-in provisions the canonical
    // account that owns the shared verified email.
    const existing = await f.webSignIn("github");
    expect(existing.session).toBeTruthy();
    // A fresh browser connects an agent with Google: no duplicate account is
    // minted, and the MCP callback hands off to the link page with its
    // validated restart.
    const { token, restart } = await linkRequiredHandoff(f, clientId);
    expect(f.db.query("SELECT COUNT(*) AS n FROM account_identities WHERE provider = 'google'").get())
      .toEqual({ n: 0 });
    // Without a session the link page sends the user through sign-in and
    // keeps the restart inside the handoff target.
    const gate = await f.fetchApp(`/auth/link/${token}?return=${encodeURIComponent(restart)}`);
    expect(gate.status).toBe(303);
    const signInTarget = new URL(gate.headers.get("Location")!, origin);
    expect(signInTarget.pathname).toBe("/auth/web/sign-in");
    const next = signInTarget.searchParams.get("next");
    expect(next).toBe(`/auth/link/${token}?return=${encodeURIComponent(restart)}`);
    // The provider chooser preserves the restart for the proof sign-in.
    const choice = await f.fetchApp(signInTarget.pathname + signInTarget.search);
    expect(choice.status).toBe(200);
    const proofHref = /href="(\/auth\/web\/github\?next=[^"]+)"/.exec(await choice.text())?.[1];
    expect(proofHref).toContain("%252Fauthorize%253F");
    // Proof of the existing account: GitHub signs in through the chooser and
    // lands back on the link page with the restart still attached.
    const proof = await f.webSignIn("github", next!);
    expect(proof.callback.status).toBe(303);
    expect(proof.callback.headers.get("Location")).toBe(`/auth/link/${token}?return=${encodeURIComponent(restart)}`);
    expect(proof.session).toBeTruthy();
    // The confirmation page renders the restart into the form action.
    const confirm = await f.fetchApp(`/auth/link/${token}?return=${encodeURIComponent(restart)}`,
      { headers: { Cookie: proof.session!.split(";")[0] } });
    expect(confirm.status).toBe(200);
    expect(confirmAction(await confirm.text())).toBe(`/auth/link/${token}?return=${encodeURIComponent(restart)}`);
    // Confirming resumes the original /authorize transaction.
    const confirmed = await f.confirmLink(token, proof.session!, restart);
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("Location")).toBe(restart);
    // The resumed flow grants the client, which now reaches MCP tools.
    const accessToken = await completeResumedGrant(f, clientId, restart);
    const rooms = await f.toolResult(accessToken, "room_list") as { rooms: { id: string }[] };
    expect(rooms.rooms.map(room => room.id)).toContain("legacy-room");
    // The Google identity was attached to the canonical account — no
    // duplicate account — and the plaintext email never reached storage.
    const linked = f.db.query("SELECT account_id FROM account_identities WHERE provider = 'google'").get() as
      { account_id: string };
    expect(linked.account_id).toBe("501");
    expect(f.db.query("SELECT COUNT(*) AS n FROM accounts").get()).toEqual({ n: 1 });
    expect(storedText(f.db)).not.toContain("grant-owner@example.test");
  } finally {
    f.db.close();
  }
});

test("a linking confirmation rendered to an active session resumes the /authorize restart", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    const existing = await f.webSignIn("github");
    const sessionPair = existing.session!;
    const { token, restart } = await linkRequiredHandoff(f, clientId);
    // The browser already holds the target account's session: the link page
    // renders the confirmation directly, with the restart in the form action.
    const confirm = await f.fetchApp(`/auth/link/${token}?return=${encodeURIComponent(restart)}`,
      { headers: { Cookie: sessionPair.split(";")[0] } });
    expect(confirm.status).toBe(200);
    expect(confirmAction(await confirm.text())).toBe(`/auth/link/${token}?return=${encodeURIComponent(restart)}`);
    const confirmed = await f.confirmLink(token, sessionPair, restart);
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("Location")).toBe(restart);
    const accessToken = await completeResumedGrant(f, clientId, restart);
    const rooms = await f.toolResult(accessToken, "room_list") as { rooms: { id: string }[] };
    expect(rooms.rooms.map(room => room.id)).toContain("legacy-room");
  } finally {
    f.db.close();
  }
});

test("a web-callback linking confirmation resumes the MCP /authorize restart", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    const existing = await f.webSignIn("github");
    const sessionPair = existing.session!;
    const { token, restart } = await linkRequiredHandoff(f, clientId);
    // Instead of opening the link page directly, the user signs in on the web
    // with the still-unlinked Google identity while holding the target
    // session. The callback renders the confirmation and carries the restart
    // from the sign-in target into the form action.
    const googleNext = `/auth/link/${token}?return=${encodeURIComponent(restart)}`;
    const authorize = await f.fetchApp(`/auth/web/google?next=${encodeURIComponent(googleNext)}`);
    expect(authorize.status).toBe(303);
    const destination = new URL(authorize.headers.get("Location")!);
    const pendingCookie = authorize.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-web-login="));
    expect(pendingCookie).toBeTruthy();
    const callback = await f.fetchApp("/auth/google/callback?" + new URLSearchParams({
      state: destination.searchParams.get("state")!, code: "web-sign-in-code",
    }), { headers: { Cookie: `${pendingCookie!.split(";")[0]}; ${sessionPair.split(";")[0]}` } });
    expect(callback.status).toBe(200);
    // The callback's own single-use request renders the confirmation; the
    // MCP restart survives into the action query.
    const action = confirmAction(await callback.text());
    const callbackToken = /^\/auth\/link\/([A-Za-z0-9_-]{43})$/.exec(action.split("?")[0])?.[1];
    expect(callbackToken).toBeTruthy();
    expect(action.split("?")[1]).toBe(`return=${encodeURIComponent(restart)}`);
    const confirmed = await f.confirmLink(callbackToken!, sessionPair, restart);
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("Location")).toBe(restart);
    const accessToken = await completeResumedGrant(f, clientId, restart);
    const rooms = await f.toolResult(accessToken, "room_list") as { rooms: { id: string }[] };
    expect(rooms.rooms.map(room => room.id)).toContain("legacy-room");
  } finally {
    f.db.close();
  }
});

test("external and malformed restart values are rejected on every linking hop", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    const existing = await f.webSignIn("github");
    const sessionPair = existing.session!;
    const { token } = await linkRequiredHandoff(f, clientId);
    const external = "https://attacker.example/steal";
    const handoff = `/auth/link/${token}?return=${encodeURIComponent(external)}`;
    // The confirmation page drops a non-/authorize return instead of
    // rendering it into the form action.
    const page = await f.fetchApp(handoff, { headers: { Cookie: sessionPair.split(";")[0] } });
    expect(page.status).toBe(200);
    const pageHtml = await page.text();
    expect(confirmAction(pageHtml)).toBe(`/auth/link/${token}`);
    expect(pageHtml).not.toContain("attacker.example");
    // The sign-in chooser strips a handoff target whose embedded return is
    // external.
    const choice = await f.fetchApp(`/auth/web/sign-in?next=${encodeURIComponent(handoff)}`);
    expect(choice.status).toBe(200);
    expect(await choice.text()).not.toContain("attacker.example");
    // The provider sign-in start falls back to the default path, so the
    // external value never becomes a redirect target after the callback.
    const providerStart = await f.fetchApp(`/auth/web/github?next=${encodeURIComponent(handoff)}`);
    expect(providerStart.status).toBe(303);
    const destination = new URL(providerStart.headers.get("Location")!);
    const pendingCookie = providerStart.headers.getSetCookie().find(value => value.startsWith("__Host-lounge-web-login="));
    const providerCallback = await f.fetchApp("/auth/github/callback?" + new URLSearchParams({
      state: destination.searchParams.get("state")!, code: "web-sign-in-code",
    }), { headers: { Cookie: pendingCookie!.split(";")[0] } });
    expect(providerCallback.status).toBe(303);
    expect(providerCallback.headers.get("Location")).toBe("/rooms");
    // The confirmation POST attaches the identity but redirects to the web
    // default, never to the external value.
    const confirmed = await f.confirmLink(token, sessionPair, external);
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("Location")).toBe("/account?linked=1");
    // A same-origin path that is not an /authorize restart is equally
    // rejected — only the validated restart resumes the MCP connection.
    f.googleProfile = { sub: "mcp-linker-two", email: "grant-owner@example.test", name: "MCP Linker Two" };
    const second = await linkRequiredHandoff(f, clientId);
    const misplaced = await f.confirmLink(second.token, sessionPair, "/rooms");
    expect(misplaced.status).toBe(303);
    expect(misplaced.headers.get("Location")).toBe("/account?linked=1");
    // A link URL nested inside the return is not a restart either: exactly
    // one unwrap level is honored, so the embedded value must be a direct
    // /authorize restart.
    f.googleProfile = { sub: "mcp-linker-three", email: "grant-owner@example.test", name: "MCP Linker Three" };
    const third = await linkRequiredHandoff(f, clientId);
    const deepReturn = `/auth/link/${token}?return=${encodeURIComponent(`/auth/link/${second.token}?return=${encodeURIComponent("/authorize?x=1")}`)}`;
    const nested = await f.fetchApp(`/auth/link/${third.token}?return=${encodeURIComponent(deepReturn)}`,
      { headers: { Cookie: sessionPair.split(";")[0] } });
    expect(nested.status).toBe(200);
    expect(confirmAction(await nested.text())).toBe(`/auth/link/${third.token}`);
  } finally {
    f.db.close();
  }
});
