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
  const newRoomPath = "/rooms/new/";
  assert.match(await (await call(newRoomPath)).text(), /next=%2Frooms%2Fnew%2F/);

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
  const groups = [...rooms.matchAll(/<section class="room-group (private|public|closed)"[^>]*>([\s\S]*?)<\/section>/g)];
  assert.deepEqual(groups.map(group => group[1]), ["private", "public", "closed"]);
  assert.match(groups[0][2], /Open private rooms[\s\S]*href="\/rooms\/web-owned"/);
  assert.match(groups[1][2], /Open public rooms[\s\S]*href="\/rooms\/web-member"/);
  assert.match(groups[2][2], /Closed rooms[\s\S]*href="\/rooms\/web-closed"/);
  assert.match(groups[2][2], /<details>\s*<summary class="group-heading">/);
  assert.doesNotMatch(groups[0][2] + groups[1][2], /<details/);
  for (const group of groups) {
    assert.equal([...group[2].matchAll(/href="\/rooms\//g)].length, 1);
    assert.match(group[2], /class="group-count">1 room</);
  }
  assert.doesNotMatch(rooms, /Invited room|Unrelated room|Lounge demo/);
  assert.match(rooms, /href="\/rooms\/new\/">Create room/);

  const room = await callWith("/rooms/web-owned", cookie);
  const roomHtml = await room.text();
  assert.equal(room.status, 200);
  assert.match(roomHtml, /Confirm &\#60;release&\#62;/);
  assert.match(roomHtml, /In progress/);
  assert.match(roomHtml, /@teammate/);
  assert.doesNotMatch(roomHtml, /pending-invitee/);
  assert.match(roomHtml, /Agent and CLI participants \(1\)/);
  assert.match(roomHtml, /Verification agent[\s\S]*source-mcp[\s\S]*MCP verification note &\#60;safe&\#62;/);
  assert.match(await (await callWith("/rooms/web-member", cookie)).text(), /No tasks in this room yet/);
  const closed = await callWith("/rooms/web-closed", cookie);
  assert.equal(closed.status, 200);
  const closedHtml = await closed.text();
  assert.match(closedHtml, /Source unavailable/);
  const older = /href="(\/rooms\/web-closed\?before=\d+)#activity">Older activity/.exec(closedHtml)?.[1];
  assert.ok(older);
  const olderHtml = await (await callWith(older, cookie)).text();
  assert.match(olderHtml, /Archived entry 1</);
  assert.doesNotMatch(olderHtml, /Archived entry 2</);
  for (const id of ["web-invited", "web-unrelated", "demo", "does-not-exist"]) {
    assert.equal((await callWith("/rooms/" + id, cookie)).status, 404);
  }

  const form = await callWith(newRoomPath, cookie);
  assert.equal(form.status, 200);
  assert.equal(form.headers.get("Referrer-Policy"), "same-origin");
  assert.match(await form.text(), /value="private" checked/);
  const post = (details: Record<string, string>, credential?: string, source = origin) => call(newRoomPath, {
    method: "POST", headers: { Origin: source, ...(credential ? { Cookie: credential } : {}) },
    body: new URLSearchParams(details),
  });
  const draft = { room: "web-created-private", name: "Web-created private room", goal: "Plan the release", context: "Member-only instructions" };
  assert.equal((await post(draft)).status, 401);
  assert.equal((await post(draft, cookie, "https://example.com")).status, 403);
  const invalid = await post({ ...draft, room: "bad slug", name: "<Draft>" }, cookie);
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /value="&#60;Draft&#62;"/);
  const created = await post(draft, cookie);
  assert.equal(created.status, 303);
  assert.equal(created.headers.get("Location"), "/rooms/web-created-private");
  const createdRoom = await callWith(created.headers.get("Location")!, cookie);
  assert.equal(createdRoom.status, 200);
  const createdHtml = await createdRoom.text();
  assert.match(createdHtml, /Web-created private room[\s\S]*Owner[\s\S]*Private[\s\S]*No tasks/);
  assert.match(createdHtml, /Room created[\s\S]*@oauth-test[\s\S]*source-web/);
  assert.equal((await post(draft, cookie)).status, 409);
  const publicRoom = await post({ ...draft, room: "web-created-public", name: "Web-created public room", visibility: "public", "public-description": "Public summary" }, cookie);
  assert.equal(publicRoom.status, 303);
  assert.equal(publicRoom.headers.get("Location"), "/rooms/web-created-public");
  const directory = (await (await call("/v1/public/rooms")).json()).rooms;
  assert.ok(directory.some((room: { id: string; description: string }) => room.id === "web-created-public" && room.description === "Public summary"));
  assert.doesNotMatch(JSON.stringify(directory), /web-created-private|Member-only instructions|Plan the release/);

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
  console.log("Web rooms passed: GitHub sign-in, membership, task rendering, private and public creation, and sign-out.");
}
