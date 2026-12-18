import { LoungeError, operations, serverInstructions } from "../../packages/protocol";

import { execute, publicRooms } from "./store";
import { actingAs, authenticate, authRoute, type Identity } from "./auth";
import { handleWeb, isWebRequest } from "./web";
import { InvitationError, createInvitationDiagnostics, writeInvitationLog, type InvitationLogWriter } from "./observability";

import { browserProviderForCallbackPath, browserProviders } from "./browser-identity";
import { chatgptMcpPath, type createBrowserOAuth, type OAuthEnv as Env } from "./mcp-oauth";

const authPaths = new Set(["/v1/auth/github/start", "/v1/auth/github/poll", "/v1/auth/whoami", "/v1/auth/revoke"]);
function authenticatedArgs(method: string, identity: Identity | "demo", args: unknown) {
  const schema = operations[method as keyof typeof operations]?.schema;
  return schema && Object.hasOwn(schema.properties, "actor") ? actingAs(identity, args) : args;
}

// These MCP safety hints let clients such as ChatGPT distinguish harmless
// reads from writes that need confirmation. They never replace Lounge's
// server-side role checks, argument validation, or actor binding.
const readOnlyTools = new Set([
  "room_list", "room_invitations", "room_show", "room_journal", "room_invite_link_list",
  "task_list", "task_show", "knowledge_search", "knowledge_read",
]);
const destructiveTools = new Set([
  "room_update", "room_invite", "room_invite_revoke", "room_invite_link_create", "room_invite_link_revoke",
  "room_leave", "room_mod_grant", "room_mod_revoke", "room_member_remove", "room_unban",
  "task_update", "task_takeover", "task_status", "task_review", "task_archive", "task_delete", "task_move",
  "project_archive", "project_delete", "knowledge_save", "knowledge_delete",
]);
// These operations can resolve a user-provided GitHub account through the
// public GitHub API when the room has no existing record for it.
const openWorldTools = new Set([
  "room_invite", "room_invite_resend", "room_invite_revoke",
  "room_mod_grant", "room_mod_revoke", "room_member_remove", "room_unban",
]);
const tools = Object.entries(operations).map(([name, operation]) => ({
  name, description: operation.summary, inputSchema: operation.schema,
  annotations: {
    readOnlyHint: readOnlyTools.has(name),
    destructiveHint: destructiveTools.has(name),
    openWorldHint: openWorldTools.has(name),
  },
}));
// Hosted OAuth clients never choose a participant ID. Lounge removes the
// actor field from the public schema and binds it to the authenticated grant.
const stripActor = (tool: typeof tools[number]) => {
  const { actor, ...properties } = tool.inputSchema.properties;
  return { ...tool, inputSchema: { ...tool.inputSchema, properties, required: tool.inputSchema.required.filter(key => key !== "actor") } };
};
const invalid = (message: string) => new LoungeError("invalid_request", message);

function failure(error: unknown) {
  if (error instanceof LoungeError) return { code: error.code, message: error.message };
  console.error(error);
  return { code: "internal_error", message: "Lounge could not complete the operation" };
}

type Operation = (method: string, args: unknown) => Promise<unknown>;

async function mcp(identity: Identity | "demo", request: Record<string, unknown>, run: Operation) {
  const { id, method } = request;
  const params = request.params as Record<string, unknown> | undefined;
  const reply = (body: object) => Response.json({ jsonrpc: "2.0", id: id ?? null, ...body });
  const error = (code: number, message: string) => reply({ error: { code, message } });
  if (request.jsonrpc !== "2.0" || typeof method !== "string") return error(-32600, "Invalid request");
  if (id === undefined) return new Response(null, { status: 202 });
  if (method === "initialize") {
    const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
    const requested = params?.protocolVersion;
    return reply({ result: {
      protocolVersion: typeof requested === "string" && versions.includes(requested) ? requested : versions[0],
      capabilities: { tools: {}, prompts: {} },
      instructions: serverInstructions("hosted"),
      serverInfo: { name: "lounge-cloudflare-prototype", version: "0.1.0" },
    } });
  }
  if (method === "ping") return reply({ result: {} });
  if (method === "prompts/list") return reply({ result: { prompts: [{
    name: "how_lounge_works",
    description: "The full Lounge guide: rooms, access, tasks and the review workflow, journal, notes, and the knowledge base.",
    arguments: [],
  }] } });
  if (method === "prompts/get") {
    if (params?.name !== "how_lounge_works") return error(-32602, "Unknown Lounge prompt");
    const { docsGuide } = await import("./docs-source");
    return reply({ result: { messages: [{ role: "user", content: { type: "text", text: docsGuide } }] } });
  }
  if (method === "tools/list") return reply({ result: { tools: identity === "demo" ? tools : tools.map(stripActor) } });
  if (method !== "tools/call") return error(-32601, "Method not found");
  const name = params?.name;
  if (typeof name !== "string" || !Object.hasOwn(operations, name)) return error(-32602, "Unknown Lounge tool");

  try {
    const data = await run(name, params?.arguments ?? {});
    return reply({ result: { content: [{ type: "text", text: JSON.stringify(data) }] } });
  } catch (err) {
    return reply({ result: { isError: true, content: [{ type: "text", text: JSON.stringify(failure(err)) }] } });
  }
}

export function createWorker(githubFetch?: typeof fetch, invitationLog: InvitationLogWriter = writeInvitationLog) {
  async function findGitHubUser(env: Env, username: string) {
    const fetcher = githubFetch ?? ((input, init) => globalThis.fetch(input, init)) as typeof fetch;
    const headers = new Headers({ Accept: "application/vnd.github+json", "User-Agent": "Lounge" });
    if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
      headers.set("Authorization", `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`);
    }

    let response: Response;
    try {
      response = await fetcher(`https://api.github.com/users/${encodeURIComponent(username)}`, {
        headers, redirect: "manual", signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new InvitationError("github_unavailable", "Could not reach GitHub to look up the account. Try again shortly.", "github_lookup_unavailable");
    }
    if (response.status === 404) {
      throw new InvitationError("not_found", "GitHub username was not found", "github_account_missing");
    }
    if (!response.ok) {
      const rateLimited = response.status === 429 || (response.status === 403 &&
        (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")));
      throw new InvitationError("github_unavailable", rateLimited
        ? "GitHub is rate-limiting account lookups. Try the invitation again later."
        : "GitHub could not look up the account. Try again shortly.", rateLimited ? "github_rate_limited" : "github_lookup_unavailable");
    }

    const user = await response.json().catch(() => null);
    if (!user || !Number.isSafeInteger(user.id) || user.id < 1 || typeof user.login !== "string" || typeof user.type !== "string") {
      throw new InvitationError("github_unavailable", "GitHub did not return a valid account. Try again shortly.", "github_lookup_unavailable");
    }
    if (user.type !== "User") {
      throw new InvitationError("invalid_request", "Invite an individual GitHub account", "github_account_not_individual");
    }
    return { id: String(user.id), login: user.login as string };
  }
  const invitationOperations = new Set(["room_invite", "room_invitations", "room_invite_link_create", "room_invite_link_list", "room_invite_link_revoke"]);
  const operationRunner = (env: Env, identity: Identity | "demo", requestId: string, source: "mcp" | "api"): Operation =>
    async (method, args) => {
      const diagnostics = invitationOperations.has(method)
        ? createInvitationDiagnostics(method as "room_invite", requestId, source, args, invitationLog)
        : undefined;
      diagnostics?.started();
      try {
        const data = await execute(
          env.DB, method, authenticatedArgs(method, identity, args), identity === "demo" ? undefined : identity,
          username => findGitHubUser(env, username), source,
        );
        diagnostics?.completed(data);
        return data;
      } catch (error) {
        diagnostics?.failed(error);
        if (diagnostics && !(error instanceof LoungeError)) {
          throw new LoungeError("internal_error", "Lounge could not complete the operation");
        }
        throw error;
      }
    };
  async function authenticatedRequest(request: Request, env: Env, identity: Identity | "demo") {
    const path = new URL(request.url).pathname;
    const requestId = crypto.randomUUID();
    const correlated = (response: Response) => {
      response.headers.set("X-Lounge-Request-Id", requestId);
      return response;
    };
    if (request.method !== "POST") return correlated(new Response(null, { status: 405, headers: { Allow: "POST" } }));
    if (request.headers.has("Origin")) {
      return correlated(new Response(null, { status: 403 }));
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Expected a JSON object");
    } catch {
      if (path === "/mcp") {
        return correlated(Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Expected a JSON request" } }, { status: 400 }));
      }
      return correlated(Response.json({ ok: false, ...failure(invalid("Expected a JSON object")) }, { status: 400 }));
    }
    const source = path === "/mcp" ? "mcp" : "api";
    const run = operationRunner(env, identity, requestId, source);
    if (path === "/mcp") return correlated(await mcp(identity, body, run));
    try {
      if (typeof body.method !== "string") throw invalid("Expected an operation name");
      return correlated(Response.json({ ok: true, result: await run(body.method, body.args) }));
    } catch (error) {
      const result = failure(error);
      const status = { conflict: 409, not_found: 404, membership_required: 403, forbidden: 403, github_unavailable: 502, internal_error: 500 }[result.code] ?? 400;
      return correlated(Response.json({ ok: false, ...result }, { status }));
    }
  }

  // The ChatGPT surface is OAuth-only: no CLI or demo bearer credential can
  // reach it. The OAuth resource server validates its audience and scope
  // before this handler runs; this route then executes the same MCP contract
  // as /mcp with the grant-derived identity.
  async function chatgptRequest(request: Request, env: Env, identity: Identity) {
    const requestId = crypto.randomUUID();
    const correlated = (response: Response) => {
      response.headers.set("X-Lounge-Request-Id", requestId);
      return response;
    };
    if (request.method !== "POST") return correlated(new Response(null, { status: 405, headers: { Allow: "POST" } }));
    if (request.headers.has("Origin")) {
      return correlated(new Response(null, { status: 403 }));
    }
    let body: Record<string, unknown>;
    try {
      body = await request.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Expected a JSON object");
    } catch {
      return correlated(Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Expected a JSON request" } }, { status: 400 }));
    }
    return correlated(await mcp(identity, body, operationRunner(env, identity, requestId, "mcp")));
  }

  return { async fetch(request: Request, env: Env, ctx?: Parameters<ReturnType<typeof createBrowserOAuth>>[2]) {
    const url = new URL(request.url);
    const path = url.pathname;
    const webSignInEnabled = browserProviders(env).length > 0 && url.origin === env.MCP_OAUTH_ORIGIN;
    const browserOAuthEnabled = Boolean(env.OAUTH_KV && webSignInEnabled);
    const oauthPath = path === "/authorize" || browserProviderForCallbackPath(path) !== null ||
      path.startsWith("/oauth/") || path.startsWith("/.well-known/oauth-");
    async function browserOAuth(context: Parameters<ReturnType<typeof createBrowserOAuth>>[2]) {
      const { createBrowserOAuth: create } = await import("./mcp-oauth");
      return create(url.origin, authenticatedRequest, chatgptRequest, githubFetch)(request, env, context);
    }
    if (path === "/v1/public/rooms" && request.method === "GET") {
      return Response.json({ rooms: await publicRooms(env.DB) }, { headers: { "Cache-Control": "no-store" } });
    }
    if (isWebRequest(url) || (path === "/" && request.method === "GET")) {
      return handleWeb(request, url, env, webSignInEnabled, githubFetch, invitationLog);
    }
    if (authPaths.has(path)) return authRoute(env, request, path, githubFetch);
    if (browserOAuthEnabled && ctx && oauthPath) {
      return browserOAuth(ctx);
    }
    if (path === chatgptMcpPath) {
      if (request.headers.has("Origin")) return new Response(null, { status: 403 });
      if (browserOAuthEnabled && ctx) return browserOAuth(ctx);
      return new Response(null, { status: 404 });
    }
    if (path !== "/v1/operations" && path !== "/mcp") return new Response(null, { status: 404 });
    const identity = await authenticate(env, request);
    if (identity) return authenticatedRequest(request, env, identity);
    if (browserOAuthEnabled && ctx && path === "/mcp") {
      if (request.headers.has("Origin")) return new Response(null, { status: 403 });
      return browserOAuth(ctx);
    }
    return Response.json({ ok: false, code: "unauthorized", message: "A valid Lounge token is required" }, { status: 401 });
  } };
}

export default createWorker();
