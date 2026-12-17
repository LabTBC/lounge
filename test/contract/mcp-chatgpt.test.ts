import { expect, test } from "bun:test";
import { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hash } from "../../apps/cloudflare/auth";
import type { D1 } from "../../apps/cloudflare/store";
import { createWorker } from "../../apps/cloudflare/worker";

// The read-only ChatGPT MCP surface at /mcp/chatgpt: its own OAuth resource
// and scope, a server-side default-deny tool allowlist, no prompts, and
// audience isolation from the full /mcp surface in both directions.

const origin = "https://lounge.example";
const mcpResource = `${origin}/mcp`;
const chatgptResource = `${origin}/mcp/chatgpt`;
const chatgptMetadataPath = "/.well-known/oauth-protected-resource/mcp/chatgpt";
const chatgptAllowlist = ["room_list", "room_invitations", "room_show", "room_journal",
  "task_list", "task_show", "knowledge_search", "knowledge_read"];
const redirectUri = "https://mcp-client.example/callback";
const codeVerifier = "0123456789".repeat(6);
const codeChallenge = new Bun.CryptoHasher("sha256").update(codeVerifier).digest("base64url");
// A CLI bearer credential that is valid on /mcp; the read-only surface must
// refuse it because it is OAuth-only.
const cliToken = "lounge_" + "1".repeat(64);
const cliTokenHash = await hash(cliToken);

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
      ('reader-room', 'Reader room', 'Keep the read-only surface honest',
        'Prove the allowlisted tools read real data', 'Reads succeed and writes are refused',
        'The read-only fixture', 'none', 'Every read passes', 'Member-only working notes', 'active', 'private');
    INSERT INTO room_access (room, github_id, role, grants, mod_rank, github_login) VALUES
      ('reader-room','501','owner',NULL,0,'reader-login');
    INSERT INTO members (room, actor) VALUES ('reader-room', 'github:501:reader-agent');
    INSERT INTO tasks (id, room, title, description, status, owner) VALUES
      ('reader-task', 'reader-room', 'Read-only task', 'A task the read-only surface can show', 'open', 'github:501:reader-agent');
    INSERT INTO activity (room, task, actor, kind, message) VALUES
      ('reader-room', NULL, 'github:501:reader-agent', 'room_note', 'A journal entry the read-only surface can read');
    INSERT INTO lounge_tokens (token_hash, github_id, github_login, actor, expires_at) VALUES
      ('${cliTokenHash}', '501', 'reader-login', 'github:501:cli', unixepoch() + 3600);
  `);
  const identityFetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "test-github-access-token" });
    if (url === "https://api.github.com/user") return Response.json({ id: 501, login: "oauth-test" });
    if (url === "https://api.github.com/user/emails") return Response.json([{ email: "reader@example.test", verified: true, primary: true }]);
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
  const worker = createWorker(identityFetch);
  const env = {
    DB: d1From(db), OAUTH_KV: memoryKv(),
    GITHUB_CLIENT_ID: "test-app", GITHUB_CLIENT_SECRET: "test-secret",
    MCP_OAUTH_ORIGIN: origin,
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const fetchApp = (path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(origin + path, { redirect: "manual", ...init }), env, ctx);
  // The same authorization-server options as mcp-oauth.ts, so grants minted
  // directly here reproduce what production persists.
  const oauth = new OAuthAuthorizationServer({
    issuer: origin, resources: [mcpResource, chatgptResource], defaultResource: mcpResource, legacyGrantResource: mcpResource,
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true, scopesSupported: ["mcp:access", "chatgpt:read"], accessTokenTTL: 3600,
  }).getOAuthApi(env);
  const registerClient = async () => {
    const registration = await fetchApp("/oauth/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Test <Agent>", redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    });
    expect(registration.status).toBe(201);
    return (await registration.json() as { client_id: string }).client_id;
  };
  const authorizeParams = (clientId: string, resource: string, scope: string, withResource = true) => new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: codeChallenge, code_challenge_method: "S256",
    ...(withResource ? { resource } : {}), scope,
  });
  const exchangeTokens = async (code: string, clientId: string, resource: string) => {
    const tokens = await fetchApp("/oauth/token", {
      method: "POST", body: new URLSearchParams({
        grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri,
        code_verifier: codeVerifier, resource,
      }),
    });
    expect(tokens.status).toBe(200);
    return await tokens.json() as { access_token: string; refresh_token?: string };
  };
  const exchange = async (code: string, clientId: string, resource: string) =>
    (await exchangeTokens(code, clientId, resource)).access_token;
  const rpc = (path: string, token: string | null, method: string, params: object = {}) => fetchApp(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  // One full browser consent + GitHub callback round for one resource.
  const browserGrantToken = async (clientId: string, resource: string, scope: string) => {
    const consent = await fetchApp(`/authorize?${authorizeParams(clientId, resource, scope)}`);
    expect(consent.status).toBe(200);
    const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())?.[1];
    expect(handle).toBeTruthy();
    const approved = await fetchApp("/authorize", {
      method: "POST", headers: { Cookie: cookie(consent) },
      body: new URLSearchParams({ handle: handle!, decision: "github" }),
    });
    const upstream = await browserDestination(approved);
    expect(upstream.origin).toBe("https://github.com");
    const returned = await fetchApp("/auth/github/callback?" + new URLSearchParams({
      code: "test-github-code", state: upstream.searchParams.get("state")!,
    }), { headers: { Cookie: cookie(approved) } });
    expect(returned.status).toBe(302);
    const code = new URL(returned.headers.get("Location")!).searchParams.get("code");
    expect(code).toBeTruthy();
    return await exchange(code!, clientId, resource);
  };
  return { db, worker, env, fetchApp, oauth, registerClient, authorizeParams, exchange, exchangeTokens, rpc, browserGrantToken };
}

function cookie(response: Response) {
  const pair = response.headers.get("Set-Cookie")?.match(/(__Host-oauth-[^=; ]+=[^; ,]+)/)?.[1];
  expect(pair).toBeTruthy();
  return pair!;
}

async function browserDestination(response: Response) {
  expect(response.status).toBe(200);
  const html = await response.text();
  const href = /id="continue" href="([^"]+)"/.exec(html)?.[1];
  expect(href).toBeTruthy();
  return new URL(href!.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))));
}

test("the read-only surface publishes its own OAuth resource and scope, and /mcp keeps its own", async () => {
  const f = fixtures();
  try {
    const challenge = await f.rpc("/mcp/chatgpt", null, "tools/list");
    expect(challenge.status).toBe(401);
    const www = challenge.headers.get("WWW-Authenticate") ?? "";
    expect(www).toContain(`resource_metadata="${origin}${chatgptMetadataPath}"`);
    expect(www).toContain('scope="chatgpt:read"');

    const metadata = await (await f.fetchApp(chatgptMetadataPath)).json() as Record<string, unknown>;
    expect(metadata.resource).toBe(chatgptResource);
    expect(metadata.authorization_servers).toEqual([origin]);
    expect(metadata.scopes_supported).toEqual(["chatgpt:read"]);
    expect(metadata.bearer_methods_supported).toEqual(["header"]);
    expect(metadata.resource_name).toBe("Lounge (read-only)");

    // The full surface keeps its own document and challenge unchanged.
    const mcpChallenge = await f.rpc("/mcp", null, "tools/list");
    expect(mcpChallenge.status).toBe(401);
    expect(mcpChallenge.headers.get("WWW-Authenticate") ?? "")
      .toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
    const mcpMetadata = await (await f.fetchApp("/.well-known/oauth-protected-resource/mcp")).json() as Record<string, unknown>;
    expect(mcpMetadata.resource).toBe(mcpResource);
    expect(mcpMetadata.scopes_supported).toEqual(["mcp:access"]);
    expect(mcpMetadata.resource_name).toBe("Lounge");

    // One authorization server issues tokens for both resources.
    const server = await (await f.fetchApp("/.well-known/oauth-authorization-server")).json() as Record<string, unknown>;
    expect(server.protected_resources).toEqual([mcpResource, chatgptResource]);
    expect(server.scopes_supported).toEqual(["mcp:access", "chatgpt:read"]);
  } finally {
    f.db.close();
  }
});

test("a browser grant for the read-only surface reaches only the allowlisted tools", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    const consent = await f.fetchApp(`/authorize?${f.authorizeParams(clientId, chatgptResource, "chatgpt:read")}`);
    expect(consent.status).toBe(200);
    const consentHtml = await consent.text();
    expect(consentHtml).toContain("read your Lounge rooms, their tasks and journals, and their knowledge base");
    expect(consentHtml).not.toContain("manage their tasks and journals");
    const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)?.[1];
    expect(handle).toBeTruthy();
    const approved = await f.fetchApp("/authorize", {
      method: "POST", headers: { Cookie: cookie(consent) },
      body: new URLSearchParams({ handle: handle!, decision: "github" }),
    });
    const upstream = await browserDestination(approved);
    const returned = await f.fetchApp("/auth/github/callback?" + new URLSearchParams({
      code: "test-github-code", state: upstream.searchParams.get("state")!,
    }), { headers: { Cookie: cookie(approved) } });
    expect(returned.status).toBe(302);
    const code = new URL(returned.headers.get("Location")!).searchParams.get("code");
    expect(code).toBeTruthy();
    const granted = await f.exchangeTokens(code!, clientId, chatgptResource);
    const token = granted.access_token;
    expect(granted.refresh_token).toBeTruthy();

    const handshake = await (await f.rpc("/mcp/chatgpt", token, "initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
    })).json();
    expect(handshake.result.capabilities).toEqual({ tools: {} });
    expect(handshake.result.instructions).toContain("read-only");

    const listed = await (await f.rpc("/mcp/chatgpt", token, "tools/list")).json();
    expect(listed.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([...chatgptAllowlist].sort());
    for (const tool of listed.result.tools as { name: string; annotations: object; inputSchema: { properties: Record<string, unknown>; required: string[] } }[]) {
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
      expect(Object.hasOwn(tool.inputSchema.properties, "actor")).toBe(false);
      expect(tool.inputSchema.required).not.toContain("actor");
    }

    const prompts = await (await f.rpc("/mcp/chatgpt", token, "prompts/list")).json();
    expect(prompts.error.code).toBe(-32601);

    const rooms = await (await f.rpc("/mcp/chatgpt", token, "tools/call", { name: "room_list", arguments: {} })).json();
    expect(rooms.result.isError).toBeUndefined();
    const roomsData = JSON.parse(rooms.result.content[0].text) as { rooms: { id: string }[] };
    expect(roomsData.rooms.some(room => room.id === "reader-room")).toBe(true);
    expect(rooms.result.structuredContent).toEqual(roomsData);

    const journal = await (await f.rpc("/mcp/chatgpt", token, "tools/call", { name: "room_journal", arguments: { room: "reader-room" } })).json();
    const journalData = JSON.parse(journal.result.content[0].text) as { entries: { message: string }[] };
    expect(journalData.entries.some(entry => entry.message.includes("read-only surface can read"))).toBe(true);
    expect(journal.result.structuredContent).toEqual(journalData);

    const shown = await (await f.rpc("/mcp/chatgpt", token, "tools/call", { name: "room_show", arguments: { room: "reader-room" } })).json();
    expect(JSON.parse(shown.result.content[0].text).members.length).toBeGreaterThan(0);
    const tasks = await (await f.rpc("/mcp/chatgpt", token, "tools/call", { name: "task_list", arguments: { room: "reader-room" } })).json();
    expect(JSON.parse(tasks.result.content[0].text).tasks.some((task: { id: string }) => task.id === "reader-task")).toBe(true);
    const task = await (await f.rpc("/mcp/chatgpt", token, "tools/call", { name: "task_show", arguments: { room: "reader-room", task: "reader-task" } })).json();
    expect(JSON.parse(task.result.content[0].text).id).toBe("reader-task");
    const invitations = await (await f.rpc("/mcp/chatgpt", token, "tools/call", { name: "room_invitations", arguments: {} })).json();
    expect(invitations.result.isError).toBeUndefined();

    // Withheld operations are rejected as unknown tools, exactly like names
    // that do not exist: annotations are hints, the allowlist is the rule.
    for (const [name, args] of [
      ["room_create", { room: "nope", name: "Nope", goal: "Create a room read-only cannot", "product-requirement": "Refuse this", "expected-output": "Refusal" }],
      ["task_claim", { room: "reader-room", task: "reader-task" }],
      ["room_log", { room: "reader-room", message: "no" }],
      ["knowledge_save", { room: "reader-room", title: "Nope", body: "no" }],
      ["room_join", { room: "reader-room" }],
    ] as const) {
      const withheld = await (await f.rpc("/mcp/chatgpt", token, "tools/call", { name, arguments: args })).json();
      expect(withheld.error).toEqual({ code: -32602, message: "Unknown Lounge tool" });
    }

    // Refresh rotates the read-only grant's token for its own resource.
    const refreshed = await f.fetchApp("/oauth/token", {
      method: "POST", body: new URLSearchParams({
        grant_type: "refresh_token", refresh_token: granted.refresh_token!, client_id: clientId, resource: chatgptResource,
      }),
    });
    expect(refreshed.status).toBe(200);
    const renewed = (await refreshed.json() as { access_token: string }).access_token;
    const renewedRooms = await (await f.rpc("/mcp/chatgpt", renewed, "tools/call", { name: "room_list", arguments: {} })).json();
    expect(renewedRooms.result.isError).toBeUndefined();
  } finally {
    f.db.close();
  }
});

test("tokens are audience-bound per surface in both directions", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    const chatgptToken = await f.browserGrantToken(clientId, chatgptResource, "chatgpt:read");
    const mcpToken = await f.browserGrantToken(clientId, mcpResource, "mcp:access");

    // The full /mcp surface keeps its behavior for its own tokens.
    const listed = await (await f.rpc("/mcp", mcpToken, "tools/list")).json();
    expect(listed.result.tools.some((tool: { name: string }) => tool.name === "room_create")).toBe(true);
    const prompts = await (await f.rpc("/mcp", mcpToken, "prompts/list")).json();
    expect(prompts.result.prompts.map((prompt: { name: string }) => prompt.name)).toEqual(["how_lounge_works"]);

    // A read-only token is not valid for the full surface...
    const full = await f.rpc("/mcp", chatgptToken, "tools/list");
    expect(full.status).toBe(401);
    expect(full.headers.get("WWW-Authenticate") ?? "").toContain('error="invalid_token"');
    // ...and a full-access token is not valid for the read-only surface.
    const readonly = await f.rpc("/mcp/chatgpt", mcpToken, "tools/list");
    expect(readonly.status).toBe(401);
    expect(readonly.headers.get("WWW-Authenticate") ?? "").toContain('error="invalid_token"');
  } finally {
    f.db.close();
  }
});

test("the read-only surface is OAuth-only: CLI bearer credentials and browser origins are refused", async () => {
  const f = fixtures();
  try {
    // The CLI credential works on the full surface...
    const viaMcp = await f.rpc("/mcp", cliToken, "tools/call", { name: "room_list", arguments: {} });
    expect(viaMcp.status).toBe(200);
    expect(JSON.parse((await viaMcp.json()).result.content[0].text).rooms.some((room: { id: string }) => room.id === "reader-room")).toBe(true);
    // ...but never on the read-only surface, which answers with its OAuth challenge.
    const viaChatgpt = await f.rpc("/mcp/chatgpt", cliToken, "tools/call", { name: "room_list", arguments: {} });
    expect(viaChatgpt.status).toBe(401);
    expect(viaChatgpt.headers.get("WWW-Authenticate") ?? "").toContain(`resource_metadata="${origin}${chatgptMetadataPath}"`);
    expect(await viaChatgpt.text()).toBe("");

    // Browser-originated requests are refused before any OAuth handling.
    const originHeader = await f.fetchApp("/mcp/chatgpt", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(originHeader.status).toBe(403);
  } finally {
    f.db.close();
  }
});

test("a read-only-resource token without the read-only scope is asked to step up", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    // A grant for the read-only resource whose scope is only the full-access
    // scope: the resource server must answer insufficient_scope, naming the
    // scope the surface requires.
    const parsed = await f.oauth.parseAuthRequest(new Request(`${origin}/authorize?${f.authorizeParams(clientId, chatgptResource, "mcp:access")}`));
    const granted = await f.oauth.completeAuthorization({
      request: parsed, userId: "501", scope: ["mcp:access"], metadata: {},
      props: { actor: "github:501:misdirected-agent", accountId: "501", login: "reader-login" }, revokeExistingGrants: false,
    });
    const code = new URL(granted.redirectTo).searchParams.get("code");
    expect(code).toBeTruthy();
    const token = await f.exchange(code!, clientId, chatgptResource);

    const response = await f.rpc("/mcp/chatgpt", token, "tools/list");
    expect(response.status).toBe(403);
    const www = response.headers.get("WWW-Authenticate") ?? "";
    expect(www).toContain('error="insufficient_scope"');
    expect(www).toContain('scope="chatgpt:read"');
  } finally {
    f.db.close();
  }
});

test("an /authorize request without a resource parameter still resolves to /mcp", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    const consent = await f.fetchApp(`/authorize?${f.authorizeParams(clientId, mcpResource, "mcp:access", false)}`);
    expect(consent.status).toBe(200);
    const consentHtml = await consent.text();
    expect(consentHtml).toContain("view your Lounge rooms and manage their tasks and journals");
  } finally {
    f.db.close();
  }
});

test("a read-only caller cannot supply a mismatched actor to read another participant's knowledge", async () => {
  const f = fixtures();
  try {
    // A second participant with a private room of their own, and a knowledge
    // entry in each room. The caller's account (501) belongs to reader-room
    // only: other-room and its entry are unreachable without impersonating
    // the other participant's actor.
    f.db.exec(`
      INSERT INTO room_access (room, github_id, role, grants, mod_rank, github_login) VALUES
        ('reader-room', '502', 'member', NULL, 0, 'other-login');
      INSERT INTO members (room, actor) VALUES ('reader-room', 'github:502:other-agent');
      INSERT INTO rooms (id, name, goal, product_requirement, expected_output, background, out_of_scope, done_looks_like, context, status, visibility) VALUES
        ('other-room', 'Other room', 'Keep non-member data private',
          'Never leak to non-members', 'No leak', 'none', 'none', 'No leak', 'none', 'active', 'private');
      INSERT INTO room_access (room, github_id, role, grants, mod_rank, github_login) VALUES
        ('other-room', '502', 'owner', NULL, 0, 'other-login');
      INSERT INTO members (room, actor) VALUES ('other-room', 'github:502:other-agent');
      INSERT INTO room_knowledge (id, room, title, keywords, body, search_text, updated_by, updated_at) VALUES
        ('shared-entry', 'reader-room', 'Other participant note', 'private',
          'Another participant private working notes',
          'other participant note private another participant private working notes',
          'github:502:other-agent', '2026-12-17T00:00:00Z'),
        ('secret-entry', 'other-room', 'Other room secret', 'private',
          'Other room private working notes',
          'other room secret private other room private working notes',
          'github:502:other-agent', '2026-12-17T00:00:00Z');
    `);
    const clientId = await f.registerClient();
    const token = await f.browserGrantToken(clientId, chatgptResource, "chatgpt:read");

    // Control: with the caller's own identity the shared room entry is
    // readable, and the other room stays hidden — knowledge is room-scoped,
    // so the boundary is membership, not the actor argument.
    const ownRead = await (await f.rpc("/mcp/chatgpt", token, "tools/call",
      { name: "knowledge_read", arguments: { room: "reader-room", entry: "shared-entry" } })).json();
    expect(ownRead.result.isError).toBeUndefined();
    expect(JSON.parse(ownRead.result.content[0].text).body).toContain("private working notes");
    const ownSearch = await (await f.rpc("/mcp/chatgpt", token, "tools/call",
      { name: "knowledge_search", arguments: { room: "reader-room", query: "private" } })).json();
    expect(ownSearch.result.isError).toBeUndefined();
    expect(JSON.parse(ownSearch.result.content[0].text).entries.some((entry: { id: string }) => entry.id === "shared-entry")).toBe(true);
    const otherRoom = await (await f.rpc("/mcp/chatgpt", token, "tools/call",
      { name: "knowledge_read", arguments: { room: "other-room", entry: "secret-entry" } })).json();
    expect(JSON.parse(otherRoom.result.content[0].text)).toEqual({ code: "not_found", message: "Room other-room was not found" });

    // Supplying another participant's actor is refused before any read runs,
    // for both knowledge tools and for either room: the token can only act
    // as the identity it was granted for.
    for (const [name, args] of [
      ["knowledge_read", { room: "reader-room", entry: "shared-entry" }],
      ["knowledge_search", { room: "reader-room", query: "private" }],
      ["knowledge_read", { room: "other-room", entry: "secret-entry" }],
      ["knowledge_search", { room: "other-room", query: "secret" }],
    ] as const) {
      const forged = await (await f.rpc("/mcp/chatgpt", token, "tools/call",
        { name, arguments: { ...args, actor: "github:502:other-agent" } })).json();
      expect(forged.result.isError).toBe(true);
      expect(JSON.parse(forged.result.content[0].text)).toEqual({ code: "forbidden", message: "This token cannot act as another participant" });
      expect(forged.result.content[0].text).not.toContain("private working notes");
    }
  } finally {
    f.db.close();
  }
});
