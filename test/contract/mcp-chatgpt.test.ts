import { expect, test } from "bun:test";
import { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { operations } from "../../packages/protocol";
import { hash } from "../../apps/cloudflare/auth";
import type { D1 } from "../../apps/cloudflare/store";
import { createWorker } from "../../apps/cloudflare/worker";

// /mcp/chatgpt is a dedicated OAuth-only ChatGPT resource, but it deliberately
// runs the same complete MCP contract as /mcp. Its separate audience prevents
// cross-surface token reuse; it does not limit Lounge operations.

const origin = "https://lounge.example";
const mcpResource = `${origin}/mcp`;
const chatgptResource = `${origin}/mcp/chatgpt`;
const chatgptMetadataPath = "/.well-known/oauth-protected-resource/mcp/chatgpt";
const chatgptScope = "chatgpt:access";
const redirectUri = "https://mcp-client.example/callback";
const codeVerifier = "0123456789".repeat(6);
const codeChallenge = new Bun.CryptoHasher("sha256").update(codeVerifier).digest("base64url");
// A CLI bearer credential is valid on /mcp; ChatGPT is OAuth-only and must
// refuse it even though both surfaces have the same Lounge functionality.
const cliToken = "lounge_" + "1".repeat(64);
const cliTokenHash = await hash(cliToken);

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
      ('reader-room', 'Reader room', 'Exercise the complete ChatGPT surface',
        'Prove the ChatGPT resource executes the full hosted contract', 'Reads and writes succeed with normal permissions',
        'The full-function fixture', 'none', 'Every supported operation remains reachable', 'Member-only working notes', 'active', 'private');
    INSERT INTO room_access (room, github_id, role, grants, mod_rank, github_login) VALUES
      ('reader-room','501','owner',NULL,0,'reader-login');
    INSERT INTO members (room, actor) VALUES ('reader-room', 'github:501:reader-agent');
    INSERT INTO tasks (id, room, title, description, status, owner) VALUES
      ('reader-task', 'reader-room', 'ChatGPT task', 'A task the ChatGPT surface can change', 'open', NULL);
    INSERT INTO activity (room, task, actor, kind, message) VALUES
      ('reader-room', NULL, 'github:501:reader-agent', 'room_note', 'A journal entry the full ChatGPT surface can read');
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
    clientIdMetadataDocumentEnabled: true, scopesSupported: ["mcp:access", chatgptScope], accessTokenTTL: 3600,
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
  const browserGrantTokens = async (clientId: string, resource: string, scope: string) => {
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
    return await exchangeTokens(code!, clientId, resource);
  };
  return { db, worker, env, fetchApp, oauth, registerClient, authorizeParams, exchange, exchangeTokens, rpc, browserGrantTokens };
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

async function toolResult(f: ReturnType<typeof fixtures>, token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await f.rpc("/mcp/chatgpt", token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  const body = await response.json() as { result?: { isError?: boolean; content: { text: string }[] }; error?: unknown };
  expect(body.error).toBeUndefined();
  if (body.result?.isError) throw new Error(`${name} failed: ${body.result.content[0]?.text}`);
  return JSON.parse(body.result!.content[0].text) as Record<string, unknown>;
}

test("the full-function ChatGPT surface publishes its own OAuth resource and scope, while /mcp remains unchanged", async () => {
  const f = fixtures();
  try {
    const challenge = await f.rpc("/mcp/chatgpt", null, "tools/list");
    expect(challenge.status).toBe(401);
    const www = challenge.headers.get("WWW-Authenticate") ?? "";
    expect(www).toContain(`resource_metadata="${origin}${chatgptMetadataPath}"`);
    expect(www).toContain(`scope="${chatgptScope}"`);

    const metadata = await (await f.fetchApp(chatgptMetadataPath)).json() as Record<string, unknown>;
    expect(metadata.resource).toBe(chatgptResource);
    expect(metadata.authorization_servers).toEqual([origin]);
    expect(metadata.scopes_supported).toEqual([chatgptScope]);
    expect(metadata.bearer_methods_supported).toEqual(["header"]);
    expect(metadata.resource_name).toBe("Lounge for ChatGPT");

    // The legacy full surface keeps its discovery document and scope.
    const mcpChallenge = await f.rpc("/mcp", null, "tools/list");
    expect(mcpChallenge.status).toBe(401);
    expect(mcpChallenge.headers.get("WWW-Authenticate") ?? "")
      .toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
    const mcpMetadata = await (await f.fetchApp("/.well-known/oauth-protected-resource/mcp")).json() as Record<string, unknown>;
    expect(mcpMetadata.resource).toBe(mcpResource);
    expect(mcpMetadata.scopes_supported).toEqual(["mcp:access"]);
    expect(mcpMetadata.resource_name).toBe("Lounge");

    const server = await (await f.fetchApp("/.well-known/oauth-authorization-server")).json() as Record<string, unknown>;
    expect(server.protected_resources).toEqual([mcpResource, chatgptResource]);
    expect(server.scopes_supported).toEqual(["mcp:access", chatgptScope]);
  } finally {
    f.db.close();
  }
});

test("a ChatGPT grant has the same MCP contract and write capabilities as /mcp", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    const consent = await f.fetchApp(`/authorize?${f.authorizeParams(clientId, chatgptResource, chatgptScope)}`);
    expect(consent.status).toBe(200);
    const consentHtml = await consent.text();
    expect(consentHtml).toContain("view and manage Lounge rooms, membership, tasks, invitations, projects, and knowledge");
    expect(consentHtml).not.toContain("read-only");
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
    const chatgptGrant = await f.exchangeTokens(code!, clientId, chatgptResource);
    expect(chatgptGrant.refresh_token).toBeTruthy();
    const chatgptToken = chatgptGrant.access_token;
    const mcpToken = (await f.browserGrantTokens(clientId, mcpResource, "mcp:access")).access_token;

    const chatgptHandshake = await (await f.rpc("/mcp/chatgpt", chatgptToken, "initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
    })).json();
    const mcpHandshake = await (await f.rpc("/mcp", mcpToken, "initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
    })).json();
    expect(chatgptHandshake.result.capabilities).toEqual({ tools: {}, prompts: {} });
    expect(chatgptHandshake.result).toEqual(mcpHandshake.result);

    const chatgptTools = await (await f.rpc("/mcp/chatgpt", chatgptToken, "tools/list")).json();
    const mcpTools = await (await f.rpc("/mcp", mcpToken, "tools/list")).json();
    expect(chatgptTools.result.tools).toEqual(mcpTools.result.tools);
    expect(chatgptTools.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(Object.keys(operations).sort());
    for (const tool of chatgptTools.result.tools as { inputSchema: { properties: Record<string, unknown>; required: string[] } }[]) {
      expect(Object.hasOwn(tool.inputSchema.properties, "actor")).toBe(false);
      expect(tool.inputSchema.required).not.toContain("actor");
    }
    const annotations = new Map((chatgptTools.result.tools as { name: string; annotations: object }[])
      .map(tool => [tool.name, tool.annotations]));
    expect(annotations.get("room_list")).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(annotations.get("room_create")).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(annotations.get("room_invite")).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(annotations.get("room_invite_link_create")).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
    expect(annotations.get("task_delete")).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });

    const chatgptPrompts = await (await f.rpc("/mcp/chatgpt", chatgptToken, "prompts/list")).json();
    const mcpPrompts = await (await f.rpc("/mcp", mcpToken, "prompts/list")).json();
    expect(chatgptPrompts.result).toEqual(mcpPrompts.result);
    expect(chatgptPrompts.result.prompts.map((prompt: { name: string }) => prompt.name)).toEqual(["how_lounge_works"]);

    // Representative creation, collaboration, content, lifecycle, and
    // invitation operations must execute—not merely appear in tools/list.
    const created = await toolResult(f, chatgptToken, "room_create", {
      room: "chatgpt-full", name: "ChatGPT full contract", goal: "Coordinate real work through ChatGPT",
      "product-requirement": "Expose every hosted MCP operation with existing authorization",
      "expected-output": "A room, task, project, note, and invitation link created through ChatGPT",
      background: "This verifies full parity instead of a read-only viewer", "out-of-scope": "Changing room authorization",
      "done-looks-like": "Every representative write succeeds for the room owner",
    });
    expect(created.id).toBe("chatgpt-full");
    const joined = await toolResult(f, chatgptToken, "room_join", { room: "chatgpt-full", name: "ChatGPT test agent" });
    expect(joined.actor).toBe("github:501:test-agent");
    await toolResult(f, chatgptToken, "room_update", { room: "chatgpt-full", context: "Created from the ChatGPT MCP resource" });
    const roomNote = await toolResult(f, chatgptToken, "room_log", { room: "chatgpt-full", message: "Full ChatGPT operation path verified" });
    expect(roomNote.kind).toBe("room_note");
    const project = await toolResult(f, chatgptToken, "project_create", { room: "chatgpt-full", name: "ChatGPT release" });
    expect(project.project).toBeTruthy();
    const task = await toolResult(f, chatgptToken, "task_create", {
      room: "chatgpt-full", title: "Ship full ChatGPT parity", description: "Created from the ChatGPT resource",
    });
    expect(task.id).toBeTruthy();
    const claimed = await toolResult(f, chatgptToken, "task_claim", { room: "chatgpt-full", task: task.id });
    expect(claimed.status).toBe("in_progress");
    const taskNote = await toolResult(f, chatgptToken, "task_log", {
      room: "chatgpt-full", task: task.id, message: "ChatGPT can post task evidence",
    });
    expect(taskNote.kind).toBe("task_note");
    const saved = await toolResult(f, chatgptToken, "knowledge_save", {
      room: "chatgpt-full", title: "ChatGPT parity", keywords: "chatgpt,mcp,parity", body: "The ChatGPT resource supports the full hosted contract.",
    });
    expect(saved.id).toBeTruthy();
    const link = await toolResult(f, chatgptToken, "room_invite_link_create", { room: "chatgpt-full" });
    expect(link.invitation).toBeTruthy();
    expect(link.path).toMatch(/^\/invite\/[A-Za-z0-9_-]{43}$/);
    const revoked = await toolResult(f, chatgptToken, "room_invite_link_revoke", {
      room: "chatgpt-full", invitation: link.invitation,
    });
    expect(revoked.status).toBe("revoked");

    // Refresh remains bound to the dedicated resource and preserves writes.
    const refreshed = await f.fetchApp("/oauth/token", {
      method: "POST", body: new URLSearchParams({
        grant_type: "refresh_token", refresh_token: chatgptGrant.refresh_token!, client_id: clientId, resource: chatgptResource,
      }),
    });
    expect(refreshed.status).toBe(200);
    const renewed = (await refreshed.json() as { access_token: string }).access_token;
    const rooms = await toolResult(f, renewed, "room_list");
    expect((rooms.rooms as { id: string }[]).some(room => room.id === "chatgpt-full")).toBe(true);
  } finally {
    f.db.close();
  }
});

test("tokens remain audience-bound per surface in both directions", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    const chatgptToken = (await f.browserGrantTokens(clientId, chatgptResource, chatgptScope)).access_token;
    const mcpToken = (await f.browserGrantTokens(clientId, mcpResource, "mcp:access")).access_token;

    const listed = await (await f.rpc("/mcp", mcpToken, "tools/list")).json();
    expect(listed.result.tools.some((tool: { name: string }) => tool.name === "room_create")).toBe(true);
    const full = await f.rpc("/mcp", chatgptToken, "tools/list");
    expect(full.status).toBe(401);
    expect(full.headers.get("WWW-Authenticate") ?? "").toContain('error="invalid_token"');
    const chatgpt = await f.rpc("/mcp/chatgpt", mcpToken, "tools/list");
    expect(chatgpt.status).toBe(401);
    expect(chatgpt.headers.get("WWW-Authenticate") ?? "").toContain('error="invalid_token"');
  } finally {
    f.db.close();
  }
});

test("the full-function ChatGPT surface remains OAuth-only and rejects browser origins", async () => {
  const f = fixtures();
  try {
    const viaMcp = await f.rpc("/mcp", cliToken, "tools/call", { name: "room_list", arguments: {} });
    expect(viaMcp.status).toBe(200);
    expect(JSON.parse((await viaMcp.json()).result.content[0].text).rooms.some((room: { id: string }) => room.id === "reader-room")).toBe(true);

    const viaChatgpt = await f.rpc("/mcp/chatgpt", cliToken, "tools/call", { name: "room_list", arguments: {} });
    expect(viaChatgpt.status).toBe(401);
    expect(viaChatgpt.headers.get("WWW-Authenticate") ?? "").toContain(`resource_metadata="${origin}${chatgptMetadataPath}"`);
    expect(await viaChatgpt.text()).toBe("");

    const originHeader = await f.fetchApp("/mcp/chatgpt", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(originHeader.status).toBe(403);
  } finally {
    f.db.close();
  }
});

test("a ChatGPT-resource token without the ChatGPT access scope is asked to step up", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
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
    expect(www).toContain(`scope="${chatgptScope}"`);
  } finally {
    f.db.close();
  }
});

test("an /authorize request without a resource parameter still resolves to legacy /mcp", async () => {
  const f = fixtures();
  try {
    const clientId = await f.registerClient();
    const consent = await f.fetchApp(`/authorize?${f.authorizeParams(clientId, mcpResource, "mcp:access", false)}`);
    expect(consent.status).toBe(200);
    const consentHtml = await consent.text();
    expect(consentHtml).toContain("view and manage Lounge rooms, membership, tasks, invitations, projects, and knowledge");
  } finally {
    f.db.close();
  }
});

test("a ChatGPT caller cannot forge another participant's actor before a write executes", async () => {
  const f = fixtures();
  try {
    f.db.exec(`
      INSERT INTO room_access (room, github_id, role, grants, mod_rank, github_login) VALUES
        ('reader-room', '502', 'member', NULL, 0, 'other-login');
      INSERT INTO members (room, actor) VALUES ('reader-room', 'github:502:other-agent');
    `);
    const clientId = await f.registerClient();
    const token = (await f.browserGrantTokens(clientId, chatgptResource, chatgptScope)).access_token;
    const before = f.db.query("SELECT count(*) AS count FROM activity WHERE room = 'reader-room'").get() as { count: number };

    const forged = await (await f.rpc("/mcp/chatgpt", token, "tools/call", {
      name: "room_log", arguments: { room: "reader-room", actor: "github:502:other-agent", message: "forged write" },
    })).json();
    expect(forged.result.isError).toBe(true);
    expect(JSON.parse(forged.result.content[0].text)).toEqual({ code: "forbidden", message: "This token cannot act as another participant" });
    const after = f.db.query("SELECT count(*) AS count FROM activity WHERE room = 'reader-room'").get() as { count: number };
    expect(after.count).toBe(before.count);

    const joined = await toolResult(f, token, "room_join", { room: "reader-room", name: "ChatGPT test agent" });
    expect(joined.actor).toBe("github:501:test-agent");
    const own = await toolResult(f, token, "room_log", { room: "reader-room", message: "authenticated ChatGPT write" });
    expect(own.kind).toBe("room_note");
  } finally {
    f.db.close();
  }
});
