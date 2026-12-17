import assert from "node:assert/strict";

function cookie(response: Response, prefix: string) {
  const pair = response.headers.get("Set-Cookie")?.match(new RegExp(`(${prefix}[^=; ]+=[^; ,]+)`))?.[1];
  assert.ok(pair, `Expected a ${prefix} browser binding cookie`);
  return pair;
}

export async function browserDestination(response: Response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Location"), null);
  const policy = response.headers.get("Content-Security-Policy") ?? "";
  assert.match(policy, /form-action 'none'/);
  const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
  assert.ok(nonce);
  const html = await response.text();
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  const href = /id="continue" href="([^"]+)"/.exec(html)?.[1];
  assert.ok(href);
  return new URL(href.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))));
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
  // Task 14: the four setup sections stay collapsed, each labelled with who
  // should use it, with a recommended starting option, plus a plain-language
  // MCP explanation and a Gemini CLI choice.
  assert.match(homepage, /What is MCP\?/);
  assert.match(homepage, /Recommended start/);
  assert.match(homepage, /Gemini CLI/);
  assert.match(homepage, /gemini mcp add --transport http lounge https:\/\/lounge\.hosts\.mx\/mcp/);
  assert.match(homepage, /Run Lounge locally — for a private room on your own machine/);
  assert.doesNotMatch(homepage, /<details[^>]* open/);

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
  assert.match(consent.headers.get("Content-Security-Policy") ?? "", /form-action 'self';/);
  const consentBody = await consent.text();
  assert.match(consentBody, /Continue with GitHub/);
  assert.doesNotMatch(consentBody, /Test <Agent>/);
  const handle = /name="handle" value="([^"]+)"/.exec(consentBody)?.[1];
  assert.ok(handle);
  const approved = await call("/authorize", {
    method: "POST", headers: { Cookie: cookie(consent, "__Host-oauth-consent-") },
    body: new URLSearchParams({ handle, decision: "github" }),
  });
  const upstream = await browserDestination(approved);
  assert.equal(upstream.origin, "https://github.com");
  assert.equal(upstream.searchParams.get("redirect_uri"), origin + "/auth/github/callback");
  assert.equal(upstream.searchParams.get("scope"), "user:email");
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

  const googleConsent = await call("/authorize?" + params);
  assert.equal(googleConsent.status, 200);
  const googleConsentBody = await googleConsent.text();
  assert.match(googleConsentBody, /Continue with Google/);
  const googleHandle = /name="handle" value="([^"]+)"/.exec(googleConsentBody)?.[1];
  assert.ok(googleHandle);
  const googleApproved = await call("/authorize", {
    method: "POST", headers: { Cookie: cookie(googleConsent, "__Host-oauth-consent-") },
    body: new URLSearchParams({ handle: googleHandle, decision: "google" }),
  });
  const googleUpstream = await browserDestination(googleApproved);
  assert.equal(googleUpstream.origin, "https://accounts.google.com");
  assert.equal(googleUpstream.pathname, "/o/oauth2/v2/auth");
  assert.equal(googleUpstream.searchParams.get("redirect_uri"), origin + "/auth/google/callback");
  assert.equal(googleUpstream.searchParams.get("response_type"), "code");
  assert.equal(googleUpstream.searchParams.get("scope"), "openid email profile");
  assert.equal(googleUpstream.searchParams.get("code_challenge_method"), "S256");
  const googleCallback = "/auth/google/callback?" + new URLSearchParams({ code: "test-google-code", state: googleUpstream.searchParams.get("state")! });
  assert.equal((await call(googleCallback)).status, 400);
  const googleReturned = await call(googleCallback, { headers: { Cookie: cookie(googleApproved, "__Host-oauth-upstream-") } });
  assert.equal(googleReturned.status, 302);
  const googleClient = new URL(googleReturned.headers.get("Location")!);
  assert.equal(googleClient.origin + googleClient.pathname, redirect_uri);
  const googleCode = googleClient.searchParams.get("code");
  assert.ok(googleCode);
  const googleTokens = await call("/oauth/token", {
    method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: googleCode, client_id, redirect_uri, code_verifier, resource: mcp }),
  });
  assert.equal(googleTokens.status, 200);
  const { access_token: googleAccessToken } = await googleTokens.json();
  assert.ok(googleAccessToken);
  assert.equal((await rpc(googleAccessToken)).status, 200);
  const googleCreated = await (await rpc(googleAccessToken, "tools/call", {
    name: "room_create", arguments: {
      room: "google-oauth", name: "Google OAuth", goal: "Use Google sign-in",
      "product-requirement": "Authenticate with Google", "expected-output": "A Google-backed room",
      background: "Browser OAuth verification", "out-of-scope": "Automatic account linking",
      "done-looks-like": "The Google account owns and joins the room",
    },
  })).json();
  assert.equal(googleCreated.result.isError, undefined, JSON.stringify(googleCreated));
  const googleJoined = await (await rpc(googleAccessToken, "tools/call", {
    name: "room_join", arguments: { room: "google-oauth", name: "Google verification agent" },
  })).json();
  const googleMember = JSON.parse(googleJoined.result.content[0].text);
  assert.equal(googleMember.actor, "google:google-test-subject:test-agent");

  const tools = await rpc(access_token);
  assert.equal(tools.status, 200);
  const { result } = await tools.json();
  assert.ok(result.tools.some((tool: { name: string }) => tool.name === "room_list"));
  assert.ok(result.tools.some((tool: { name: string }) => tool.name === "room_invitations"));
  assert.ok(result.tools.some((tool: { name: string }) => tool.name === "room_invite_resend"));
  assert.ok(result.tools.some((tool: { name: string }) => tool.name === "room_invite_revoke"));
  assert.ok(result.tools.some((tool: { name: string }) => tool.name === "room_invite_link_create"));
  assert.ok(result.tools.some((tool: { name: string }) => tool.name === "room_invite_link_list"));
  assert.ok(result.tools.some((tool: { name: string }) => tool.name === "room_invite_link_revoke"));
  // Stateless handler: re-initializing mid-test is safe today; if a
  // re-initialization guard is ever added, this call must move to setup.
  const handshake = await (await rpc(access_token, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })).json();
  assert.match(handshake.result.instructions, /Another participant must review every submission/);
  assert.match(handshake.result.instructions, /When asked to set up a room/);
  assert.deepEqual(handshake.result.capabilities, { tools: {}, prompts: {} });
  const prompts = await (await rpc(access_token, "prompts/list")).json();
  assert.deepEqual(prompts.result.prompts.map((prompt: { name: string }) => prompt.name), ["how_lounge_works"]);
  // MCP Prompt.arguments must be an array of PromptArgument objects, not an
  // object. Gemini CLI validates this strictly and refuses the server's
  // prompts (and tools) when arguments is an object.
  assert.ok(Array.isArray(prompts.result.prompts[0].arguments), "prompts/list arguments must be an array");
  assert.deepEqual(prompts.result.prompts[0].arguments, []);
  const guide = await (await rpc(access_token, "prompts/get", { name: "how_lounge_works" })).json();
  const guideText = guide.result.messages[0].content.text;
  assert.match(guideText, /# Lounge guide/);
  assert.match(guideText, /How everything relates/);
  assert.match(guideText, /Setting up a room together/);
  assert.match(guideText, /knowledge_delete/);
  assert.equal((await (await rpc(access_token, "prompts/get", { name: "nope" })).json()).error.code, -32602);
  const invitations = await (await rpc(access_token, "tools/call", { name: "room_invitations", arguments: {} })).json();
  assert.deepEqual(JSON.parse(invitations.result.content[0].text),
    { invitations: [{ id: "web-invited", name: "Invited room", visibility: "private" }] });
  const callResult = await (await rpc(access_token, "tools/call", { name: "room_list", arguments: {} })).json();
  assert.ok(JSON.parse(callResult.result.content[0].text).rooms.some((room: { id: string }) => room.id === "demo"));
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
  for (const [name, args] of [
    ["room_join", { name: "Verification agent" }],
    ["room_log", { message: "MCP verification note <safe>" }],
  ] as const) {
    const { result: action } = await (await rpc(renewed, "tools/call", {
      name, arguments: { room: "web-owned", ...args },
    })).json();
    assert.equal(action.isError, undefined);
  }
  const knowledge = async (name: string, args: object) => {
    const { result: action } = await (await rpc(renewed, "tools/call", {
      name, arguments: { room: "web-owned", ...args },
    })).json();
    assert.equal(action.isError, undefined);
    return JSON.parse(action.content[0].text);
  };
  const saved = await knowledge("knowledge_save", { title: "Deployment guide", keywords: "rollout", body: "Staged deployment" });
  const found = await knowledge("knowledge_search", { query: "rollout" });
  assert.equal(found.entries[0].id, saved.id);
  assert.equal((await knowledge("knowledge_read", { entry: saved.id })).body, "Staged deployment");
  const shown = await (await rpc(renewed, "tools/call", { name: "room_show", arguments: { room: "web-owned" } })).json();
  const detail = JSON.parse(shown.result.content[0].text);
  assert.ok(detail.members.some((member: { actor: string; name: string }) =>
    member.actor === "github:501:test-agent" && member.name === "Verification agent"),
    `Expected the client-named actor with its agent name: ${JSON.stringify(detail.members)}`);
  const bare = await (await rpc(renewed, "tools/call", { name: "room_join", arguments: { room: "web-member" } })).json();
  assert.equal(bare.isError, undefined);
  // room_join returns the brief immediately, so a new joiner does not
  // need a second call to see the goal, their role, and open tasks.
  const joinedBrief = JSON.parse(bare.result.content[0].text);
  assert.equal(joinedBrief.brief.goal, "Review the guide");
  assert.equal(joinedBrief.brief.role, "moderator");
  assert.ok(Array.isArray(joinedBrief.brief.openTasks));
  const memberView = JSON.parse((await (await rpc(renewed, "tools/call", {
    name: "room_show", arguments: { room: "web-member" },
  })).json()).result.content[0].text);
  assert.ok(memberView.members.some((member: { actor: string; name: string }) =>
    member.actor === "github:501:test-agent" && member.name === "test-agent"),
    `Expected the agent label as the default name: ${JSON.stringify(memberView.members)}`);

  const cancelConsent = await call("/authorize?" + params);
  const cancelHandle = /name="handle" value="([^"]+)"/.exec(await cancelConsent.text())?.[1];
  assert.ok(cancelHandle);
  const denied = await call("/authorize", {
    method: "POST", headers: { Cookie: cookie(cancelConsent, "__Host-oauth-consent-") },
    body: new URLSearchParams({ handle: cancelHandle, decision: "deny" }),
  });
  const deniedClient = await browserDestination(denied);
  assert.equal(deniedClient.origin + deniedClient.pathname, redirect_uri);
  assert.equal(deniedClient.searchParams.get("error"), "access_denied");
  assert.equal(deniedClient.searchParams.get("state"), "agent-state");
  console.log("Browser OAuth passed: discovery, registration, GitHub and Google consent callbacks, client return, token audience, MCP access, and refresh.");
}
