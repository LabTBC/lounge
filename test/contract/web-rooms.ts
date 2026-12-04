import assert from "node:assert/strict";

function sessionCookie(response: Response, name: string) {
  const header = response.headers.getSetCookie().find(value => value.startsWith(name + "="));
  assert.ok(header, `Expected ${name} cookie`);
  assert.match(header, /; Secure; HttpOnly; SameSite=Lax/);
  return header.split(";")[0];
}

export async function verifyWebRooms(origin: string) {
  const call = (path: string, init?: RequestInit) => fetch(origin + path, { ...init, redirect: "manual" });
  const callWith = (path: string, cookie: string) => call(path, { headers: { Cookie: cookie } });
  const locked = await call("/rooms/web-owned");
  assert.match(await locked.text(), /Sign in with GitHub/);
  assert.equal(locked.headers.get("Cache-Control"), "no-store");

  const authorize = await call("/auth/web/github?next=%2Frooms%2Fweb-owned");
  assert.equal(authorize.status, 303);
  const github = new URL(authorize.headers.get("Location")!);
  assert.equal(github.origin, "https://github.com");
  assert.equal(github.searchParams.get("redirect_uri"), origin + "/auth/github/callback");
  assert.equal(github.searchParams.get("code_challenge_method"), "S256");
  const state = github.searchParams.get("state");
  assert.ok(state);
  const pending = sessionCookie(authorize, "__Host-lounge-web-login");
  const challenge = new Bun.CryptoHasher("sha256").update(pending.split("=")[1]).digest("base64url");
  assert.equal(github.searchParams.get("code_challenge"), challenge);
  const callback = "/auth/github/callback?" + new URLSearchParams({ state, code: "test-github-code" });
  assert.equal((await call(callback)).status, 400);
  const signedIn = await callWith(callback, pending);
  assert.equal(signedIn.status, 303);
  assert.equal(signedIn.headers.get("Location"), "/rooms/web-owned");
  const cookie = sessionCookie(signedIn, "__Host-lounge-session");
  assert.equal((await callWith(callback, pending)).status, 400);

  const dashboard = await callWith("/rooms", cookie);
  const rooms = await dashboard.text();
  assert.equal(dashboard.status, 200);
  assert.match(rooms, /@oauth-test/);
  assert.match(rooms, /Owned room/);
  assert.match(rooms, /Joined room/);
  assert.doesNotMatch(rooms, /Invited room|Unrelated room|Lounge demo/);

  const room = await callWith("/rooms/web-owned", cookie);
  const roomHtml = await room.text();
  assert.equal(room.status, 200);
  assert.match(roomHtml, /Confirm &\#60;release&\#62;/);
  assert.match(roomHtml, /In progress/);
  assert.match(await (await callWith("/rooms/web-member", cookie)).text(), /No tasks in this room yet/);
  for (const id of ["web-invited", "web-unrelated", "demo", "does-not-exist"]) {
    assert.equal((await callWith("/rooms/" + id, cookie)).status, 404);
  }
  const mcp = await call("/mcp", {
    method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(mcp.status, 401);
  const foreign = await call("/auth/web/sign-out", { method: "POST", headers: { Cookie: cookie, Origin: "https://example.com" } });
  assert.equal(foreign.status, 403);
  const signedOut = await call("/auth/web/sign-out", { method: "POST", headers: { Cookie: cookie, Origin: origin } });
  assert.equal(signedOut.status, 303);
  assert.match(await (await callWith("/rooms", cookie)).text(), /Sign in with GitHub/);
  console.log("Web rooms passed: GitHub callback, session isolation, owner and member access, task rendering, and sign-out.");
}
