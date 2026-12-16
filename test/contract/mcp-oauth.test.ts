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
    "0017_room_invite_links.sql", "0018_account_linking.sql"]) {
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
  `);
  const identityFetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "test-github-access-token" });
    if (url === "https://api.github.com/user") return Response.json({ id: 501, login: "oauth-test" });
    if (url === "https://api.github.com/user/emails") return Response.json([{ email: "grant-owner@example.test", verified: true, primary: true }]);
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
  const worker = createWorker(identityFetch);
  const env = {
    DB: d1From(db), OAUTH_KV: memoryKv(),
    GITHUB_CLIENT_ID: "test-app", GITHUB_CLIENT_SECRET: "test-secret",
    GOOGLE_CLIENT_ID: "test-google", GOOGLE_CLIENT_SECRET: "test-google-secret",
    MCP_OAUTH_ORIGIN: origin,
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
  const authorizeParams = (clientId: string) => new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: codeChallenge, code_challenge_method: "S256", resource, scope: "mcp:access",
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
  return { worker, env, fetchApp, oauth, registerClient, authorizeParams, exchange, rpc, toolResult };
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
