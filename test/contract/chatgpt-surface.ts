import assert from "node:assert/strict";
import { operations } from "../../packages/protocol";
import { browserDestination } from "./browser-oauth";

// Cloudflare-runtime verification of the full-function ChatGPT MCP surface:
// OAuth discovery, a browser grant, full tool exposure, representative writes,
// and audience isolation from the legacy /mcp resource.

function cookie(response: Response, prefix: string) {
  const pair = response.headers.get("Set-Cookie")?.match(new RegExp(`(${prefix}[^=; ]+=[^; ,]+)`))?.[1];
  assert.ok(pair, `Expected a ${prefix} browser binding cookie`);
  return pair;
}

export async function verifyChatgptSurface(origin: string) {
  const surface = origin + "/mcp/chatgpt";
  const scope = "chatgpt:access";
  const call = (path: string, init?: RequestInit) => fetch(origin + path, { ...init, redirect: "manual" });
  const rpc = (token?: string, method = "tools/list", params?: object) => call("/mcp/chatgpt", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const tool = async (token: string, name: string, arguments_: Record<string, unknown>) => {
    const response = await rpc(token, "tools/call", { name, arguments: arguments_ });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.result.isError, undefined, JSON.stringify(body));
    return JSON.parse(body.result.content[0].text);
  };

  const challenge = await rpc();
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get("WWW-Authenticate") ?? "", /oauth-protected-resource\/mcp\/chatgpt/);
  assert.match(challenge.headers.get("WWW-Authenticate") ?? "", /chatgpt:access/);
  const protectedResource = await (await call("/.well-known/oauth-protected-resource/mcp/chatgpt")).json();
  assert.equal(protectedResource.resource, surface);
  assert.deepEqual(protectedResource.scopes_supported, [scope]);
  assert.equal(protectedResource.resource_name, "Lounge for ChatGPT");

  const redirect_uri = "http://127.0.0.1:41159/callback";
  const registration = await call("/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "ChatGPT <Workspace>", redirect_uris: [redirect_uri], token_endpoint_auth_method: "none" }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const code_verifier = "9876543210".repeat(6);
  const code_challenge = new Bun.CryptoHasher("sha256").update(code_verifier).digest("base64url");
  const params = new URLSearchParams({
    response_type: "code", client_id, redirect_uri, code_challenge, code_challenge_method: "S256",
    state: "chatgpt-state", resource: surface, scope,
  });
  const consent = await call("/authorize?" + params);
  assert.equal(consent.status, 200);
  const consentBody = await consent.text();
  assert.match(consentBody, /view and manage Lounge rooms, membership, tasks, invitations, projects, and knowledge/);
  assert.doesNotMatch(consentBody, /read-only/);
  const handle = /name="handle" value="([^"]+)"/.exec(consentBody)?.[1];
  assert.ok(handle);
  const approved = await call("/authorize", {
    method: "POST", headers: { Cookie: cookie(consent, "__Host-oauth-consent-") },
    body: new URLSearchParams({ handle, decision: "github" }),
  });
  const upstream = await browserDestination(approved);
  assert.equal(upstream.origin, "https://github.com");
  const callback = "/auth/github/callback?" + new URLSearchParams({ code: "test-github-code", state: upstream.searchParams.get("state")! });
  const returned = await call(callback, { headers: { Cookie: cookie(approved, "__Host-oauth-upstream-") } });
  assert.equal(returned.status, 302);
  const code = new URL(returned.headers.get("Location")!).searchParams.get("code");
  assert.ok(code);
  const tokens = await call("/oauth/token", {
    method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id, redirect_uri, code_verifier, resource: surface }),
  });
  assert.equal(tokens.status, 200);
  const { access_token } = await tokens.json();
  assert.ok(access_token);

  const handshake = await (await rpc(access_token, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })).json();
  assert.deepEqual(handshake.result.capabilities, { tools: {}, prompts: {} });
  assert.doesNotMatch(handshake.result.instructions, /read-only/);
  const tools = await (await rpc(access_token)).json();
  assert.deepEqual(tools.result.tools.map((tool: { name: string }) => tool.name).sort(), Object.keys(operations).sort());
  for (const toolDefinition of tools.result.tools) {
    assert.equal(Object.hasOwn(toolDefinition.inputSchema.properties, "actor"), false);
  }
  const annotations = new Map(tools.result.tools.map((toolDefinition: { name: string; annotations: object }) =>
    [toolDefinition.name, toolDefinition.annotations]));
  assert.deepEqual(annotations.get("room_list"), { readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  assert.deepEqual(annotations.get("room_invite_link_create"), { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  const prompts = await (await rpc(access_token, "prompts/list")).json();
  assert.deepEqual(prompts.result.prompts.map((prompt: { name: string }) => prompt.name), ["how_lounge_works"]);

  const created = await tool(access_token, "room_create", {
    room: "chatgpt-full-surface", name: "ChatGPT full surface", goal: "Coordinate the full Lounge workflow through ChatGPT",
    "product-requirement": "Expose all hosted MCP operations with the current authorization model",
    "expected-output": "A room, task, note, and invitation link created through this resource",
    background: "This is a Cloudflare runtime full-parity smoke test", "out-of-scope": "Changing authorization rules",
    "done-looks-like": "Representative reads and writes finish through ChatGPT",
  });
  assert.equal(created.id, "chatgpt-full-surface");
  const joined = await tool(access_token, "room_join", { room: "chatgpt-full-surface", name: "ChatGPT runtime test" });
  assert.equal(joined.actor, "github:501:chatgpt-workspace");
  const task = await tool(access_token, "task_create", {
    room: "chatgpt-full-surface", title: "Verify full ChatGPT surface", description: "Created from the runtime smoke test",
  });
  assert.ok(task.id);
  const claimed = await tool(access_token, "task_claim", { room: "chatgpt-full-surface", task: task.id });
  assert.equal(claimed.status, "in_progress");
  const note = await tool(access_token, "room_log", { room: "chatgpt-full-surface", message: "ChatGPT full surface write verified" });
  assert.equal(note.kind, "room_note");
  const link = await tool(access_token, "room_invite_link_create", { room: "chatgpt-full-surface" });
  assert.ok(link.invitation);
  assert.match(link.path, /^\/invite\/[A-Za-z0-9_-]{43}$/);
  const revoked = await tool(access_token, "room_invite_link_revoke", { room: "chatgpt-full-surface", invitation: link.invitation });
  assert.equal(revoked.status, "revoked");

  // A full-function ChatGPT token remains unusable at the legacy endpoint.
  const full = await fetch(origin + "/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(full.status, 401);
  console.log("ChatGPT full surface passed: discovery, browser grant, full MCP contract, representative writes, and audience isolation.");
}
