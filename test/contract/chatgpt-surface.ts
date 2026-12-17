import assert from "node:assert/strict";
import { browserDestination } from "./browser-oauth";

// Cloudflare-runtime verification of the read-only ChatGPT MCP surface at
// /mcp/chatgpt: OAuth discovery, a full browser grant, the tool allowlist,
// and audience isolation from the full /mcp surface.

function cookie(response: Response, prefix: string) {
  const pair = response.headers.get("Set-Cookie")?.match(new RegExp(`(${prefix}[^=; ]+=[^; ,]+)`))?.[1];
  assert.ok(pair, `Expected a ${prefix} browser binding cookie`);
  return pair;
}

export async function verifyChatgptSurface(origin: string) {
  const surface = origin + "/mcp/chatgpt";
  const call = (path: string, init?: RequestInit) => fetch(origin + path, { ...init, redirect: "manual" });
  const rpc = (token?: string, method = "tools/list", params?: object) => call("/mcp/chatgpt", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

  const challenge = await rpc();
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get("WWW-Authenticate") ?? "", /oauth-protected-resource\/mcp\/chatgpt/);
  assert.match(challenge.headers.get("WWW-Authenticate") ?? "", /chatgpt:read/);
  const protectedResource = await (await call("/.well-known/oauth-protected-resource/mcp/chatgpt")).json();
  assert.equal(protectedResource.resource, surface);
  assert.deepEqual(protectedResource.scopes_supported, ["chatgpt:read"]);

  const redirect_uri = "http://127.0.0.1:41159/callback";
  const registration = await call("/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: 'ChatGPT <Reader>', redirect_uris: [redirect_uri], token_endpoint_auth_method: "none" }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const code_verifier = "9876543210".repeat(6);
  const code_challenge = new Bun.CryptoHasher("sha256").update(code_verifier).digest("base64url");
  const params = new URLSearchParams({
    response_type: "code", client_id, redirect_uri, code_challenge, code_challenge_method: "S256",
    state: "chatgpt-state", resource: surface, scope: "chatgpt:read",
  });
  const consent = await call("/authorize?" + params);
  assert.equal(consent.status, 200);
  const consentBody = await consent.text();
  assert.match(consentBody, /read your Lounge rooms, their tasks and journals, and their knowledge base/);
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
  assert.deepEqual(handshake.result.capabilities, { tools: {} });
  assert.match(handshake.result.instructions, /read-only/);
  const tools = await (await rpc(access_token)).json();
  assert.deepEqual(tools.result.tools.map((tool: { name: string }) => tool.name).sort(),
    ["knowledge_read", "knowledge_search", "room_invitations", "room_journal", "room_list", "room_show", "task_list", "task_show"]);
  for (const tool of tools.result.tools) {
    assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false });
    assert.equal(Object.hasOwn(tool.inputSchema.properties, "actor"), false);
  }
  const prompts = await (await rpc(access_token, "prompts/list")).json();
  assert.equal(prompts.error.code, -32601);
  const rooms = await (await rpc(access_token, "tools/call", { name: "room_list", arguments: {} })).json();
  assert.equal(rooms.result.isError, undefined, JSON.stringify(rooms));
  const roomsData = JSON.parse(rooms.result.content[0].text);
  assert.deepEqual(rooms.result.structuredContent, roomsData);
  const shown = await (await rpc(access_token, "tools/call", { name: "room_show", arguments: { room: "web-owned" } })).json();
  assert.equal(shown.result.isError, undefined, JSON.stringify(shown));
  assert.ok(JSON.parse(shown.result.content[0].text).members.length > 0);
  const withheld = await (await rpc(access_token, "tools/call", { name: "room_create", arguments: {} })).json();
  assert.deepEqual(withheld.error, { code: -32602, message: "Unknown Lounge tool" });
  // The read-only token cannot reach the full surface.
  const full = await fetch(origin + "/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(full.status, 401);
  console.log("ChatGPT read-only surface passed: discovery, browser grant, allowlist, structured content, and audience isolation.");
}
