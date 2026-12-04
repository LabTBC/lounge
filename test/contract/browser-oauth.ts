import assert from "node:assert/strict";

function cookie(response: Response, prefix: string) {
  const pair = response.headers.get("Set-Cookie")?.match(new RegExp(`(${prefix}[^=; ]+=[^; ,]+)`))?.[1];
  assert.ok(pair, `Expected a ${prefix} browser binding cookie`);
  return pair;
}

export async function verifyBrowserOAuth(origin: string) {
  const mcp = origin + "/mcp";
  const call = (path: string, init?: RequestInit) => fetch(origin + path, { ...init, redirect: "manual" });
  const rpc = (token?: string, method = "tools/list", params?: object) => call("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const homepage = await (await call("/")).text();
  assert.match(homepage, /Connect with your browser/);
  assert.ok(homepage.indexOf("Connect with your browser") < homepage.indexOf("Alternative: Sign in through the CLI"));

  const challenge = await rpc();
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get("WWW-Authenticate") ?? "", /oauth-protected-resource/);
  const protectedResource = await (await call("/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(protectedResource.resource, mcp);
  assert.deepEqual(protectedResource.authorization_servers, [origin]);
  const metadata = await (await call("/.well-known/oauth-authorization-server")).json();
  assert.equal(metadata.issuer, origin);
  assert.equal(metadata.authorization_endpoint, origin + "/authorize");
  assert.equal(metadata.registration_endpoint, origin + "/oauth/register");

  const redirect_uri = "http://127.0.0.1:41159/callback";
  const registration = await call("/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: 'Test <Agent>', redirect_uris: [redirect_uri], token_endpoint_auth_method: "none" }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  assert.ok(client_id);
  const code_verifier = "0123456789".repeat(6);
  const code_challenge = new Bun.CryptoHasher("sha256").update(code_verifier).digest("base64url");
  const params = new URLSearchParams({
    response_type: "code", client_id, redirect_uri, code_challenge, code_challenge_method: "S256",
    state: "agent-state", resource: mcp, scope: "mcp:access",
  });
  const consent = await call("/authorize?" + params);
  assert.equal(consent.status, 200);
  const consentBody = await consent.text();
  assert.match(consentBody, /Continue with GitHub/);
  assert.doesNotMatch(consentBody, /Test <Agent>/);
  const handle = /name="handle" value="([^"]+)"/.exec(consentBody)?.[1];
  assert.ok(handle);
  const approved = await call("/authorize", {
    method: "POST", headers: { Cookie: cookie(consent, "__Host-oauth-consent-") },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  assert.equal(approved.status, 302);
  const upstream = new URL(approved.headers.get("Location")!);
  assert.equal(upstream.origin, "https://github.com");
  assert.equal(upstream.searchParams.get("redirect_uri"), origin + "/auth/github/callback");
  assert.equal(upstream.searchParams.get("code_challenge_method"), "S256");
  const callback = "/auth/github/callback?" + new URLSearchParams({ code: "test-github-code", state: upstream.searchParams.get("state")! });
  assert.equal((await call(callback)).status, 400);
  const returned = await call(callback, { headers: { Cookie: cookie(approved, "__Host-oauth-upstream-") } });
  assert.equal(returned.status, 302);
  const client = new URL(returned.headers.get("Location")!);
  assert.equal(client.origin + client.pathname, redirect_uri);
  assert.equal(client.searchParams.get("state"), "agent-state");
  const code = client.searchParams.get("code");
  assert.ok(code);

  const tokens = await call("/oauth/token", {
    method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id, redirect_uri, code_verifier, resource: mcp }),
  });
  assert.equal(tokens.status, 200);
  const { access_token, refresh_token } = await tokens.json();
  assert.ok(access_token);
  assert.ok(refresh_token);
  const tools = await rpc(access_token);
  assert.equal(tools.status, 200);
  const { result } = await tools.json();
  assert.ok(result.tools.some((tool: { name: string }) => tool.name === "room_list"));
  const callResult = await (await rpc(access_token, "tools/call", { name: "room_list", arguments: {} })).json();
  assert.ok(JSON.parse(callResult.result.content[0].text).some((room: { id: string }) => room.id === "demo"));
  const cli = await call("/v1/operations", {
    method: "POST", headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ method: "room_list", args: {} }),
  });
  assert.equal(cli.status, 401);
  const refreshed = await call("/oauth/token", {
    method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token, client_id, resource: mcp }),
  });
  assert.equal(refreshed.status, 200);
  const renewed = (await refreshed.json()).access_token;
  assert.ok(renewed && renewed !== access_token);
  assert.equal((await rpc(renewed)).status, 200);
  console.log("Browser OAuth passed: discovery, registration, consent, GitHub callback, client return, token audience, MCP access, and refresh.");
}
