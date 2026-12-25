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
  assert.match(await locked.text(), /href="\/auth\/web\/sign-in[^"]*">Sign in<\/a>/);
  assert.equal(locked.headers.get("Cache-Control"), "no-store");
  const docsPageResponse = await call("/docs");
  assert.equal(docsPageResponse.status, 200);
  const docsHtml = await docsPageResponse.text();
  assert.match(docsHtml, /<h1>Lounge guide<\/h1>/);
  assert.match(docsHtml, /How everything relates/);
  assert.match(docsHtml, /<table>/);
  assert.match(docsHtml, /Contributor/);
  assert.match(docsHtml, /a contributor does the work in the room/);
  assert.match(docsHtml, /<pre><code>/);
  assert.match(docsHtml, /href="\/docs">Docs<\/a>/);
  assert.match(docsHtml, /href="\/#rooms">Public rooms<\/a>/);
  const newRoomPath = "/rooms/new/";
  assert.match(await (await call(newRoomPath)).text(), /next=%2Frooms%2Fnew%2F/);
  const boardPath = "/rooms/web-owned/board";
  assert.match(await (await call(boardPath)).text(), /next=%2Frooms%2Fweb-owned%2Fboard/);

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
  const githubEmailCookie = sessionCookie(signedIn, "__Host-lounge-account-email");
  assert.equal((await callWith(callback, pending)).status, 400);

  const googleAuthorize = await call("/auth/web/google?next=%2Frooms");
  assert.equal(googleAuthorize.status, 303);
  const google = new URL(googleAuthorize.headers.get("Location")!);
  assert.equal(google.origin, "https://accounts.google.com");
  assert.equal(google.pathname, "/o/oauth2/v2/auth");
  assert.equal(google.searchParams.get("redirect_uri"), origin + "/auth/google/callback");
  assert.equal(google.searchParams.get("scope"), "openid email profile");
  const googlePending = sessionCookie(googleAuthorize, "__Host-lounge-web-login");
  const googleCallback = "/auth/google/callback?" + new URLSearchParams({ state: google.searchParams.get("state")!, code: "test-google-code" });
  const googleSignedIn = await callWith(googleCallback, googlePending);
  assert.equal(googleSignedIn.status, 303);
  assert.equal(googleSignedIn.headers.get("Location"), "/rooms");
  const googleCookie = sessionCookie(googleSignedIn, "__Host-lounge-session");
  const googleEmailCookie = sessionCookie(googleSignedIn, "__Host-lounge-account-email");
  const googleDashboard = await callWith("/rooms", googleCookie);
  assert.equal(googleDashboard.status, 200);
  const googleDashboardText = await googleDashboard.text();
  assert.match(googleDashboardText, /google-test/);
  assert.doesNotMatch(googleDashboardText, /google-oauth@example\.test/);

  // The two provider fixtures have different verified emails. Each sees its
  // own address and connected method, with no email in the other account.
  const account = await callWith("/account", `${googleCookie}; ${googleEmailCookie}`);
  assert.equal(account.status, 200);
  const accountText = await account.text();
  assert.match(accountText, /Account settings/);
  assert.match(accountText, /google-oauth@example\.test/);
  assert.match(accountText, /<strong>Google<\/strong>/);
  assert.doesNotMatch(accountText, /<strong>GitHub<\/strong>/);
  assert.doesNotMatch(accountText, /oauth-test@example\.test/);
  assert.match(accountText, /Choose your Lounge username/);
  const githubAccount = await callWith("/account", `${cookie}; ${githubEmailCookie}`);
  assert.match(await githubAccount.text(), /oauth-test@example\.test/);
  const mismatched = await callWith("/account", `${cookie}; ${googleEmailCookie}`);
  assert.doesNotMatch(await mismatched.text(), /example\.test/);
  assert.match(await (await callWith("/account", googleCookie)).text(), /Verified email is unavailable/);
  const claimUsername = await call("/account", {
    method: "POST", headers: { Cookie: googleCookie, Origin: origin },
    body: new URLSearchParams({ username: "GoogleTest123" }),
  });
  assert.equal(claimUsername.status, 303);
  assert.equal(claimUsername.headers.get("Location"), "/account?saved=1");
  const namedDashboard = await (await callWith("/rooms", googleCookie)).text();
  assert.match(namedDashboard, /@googletest123/);
  assert.doesNotMatch(namedDashboard, /Choose your Lounge username/);
  // Signed-out visitors get the sign-in prompt for the account page too.
  assert.equal((await call("/account")).status, 200);
  assert.match(await (await call("/account")).text(), /Sign in/);

  // One Sign in control opens the provider choice and preserves the return
  // path; a signed-in visitor is sent straight to My rooms.
  const chooser = await call("/auth/web/sign-in");
  assert.equal(chooser.status, 200);
  const chooserBody = await chooser.text();
  assert.match(chooserBody, /Choose how you want to sign in\./);
  assert.match(chooserBody, /href="\/auth\/web\/google">Continue with Google<\/a>/);
  assert.match(chooserBody, /href="\/auth\/web\/github">Continue with GitHub<\/a>/);
  const chooserNext = await (await call("/auth/web/sign-in?next=%2Frooms%2Fnew%2F")).text();
  assert.ok(chooserNext.includes('href="/auth/web/google?next=%2Frooms%2Fnew%2F"'));
  assert.ok(chooserNext.includes('href="/auth/web/github?next=%2Frooms%2Fnew%2F"'));
  assert.equal((await call("/auth/web/sign-in", { method: "POST" })).status, 405);
  const chooserSignedIn = await callWith("/auth/web/sign-in", cookie);
  assert.equal(chooserSignedIn.status, 303);
  assert.equal(chooserSignedIn.headers.get("Location"), "/rooms");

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
  const invitationGroup = /<section class="room-group invitations"[^>]*>([\s\S]*?)<\/section>/.exec(rooms)?.[1];
  assert.ok(invitationGroup);
  assert.match(invitationGroup, /Invitations[\s\S]*1 pending[\s\S]*href="\/rooms\/web-invited"[\s\S]*Invited room/);
  assert.match(invitationGroup, /action="\/rooms\/web-invited\?accept-invitation=1"[\s\S]*aria-label="Accept invitation to Invited room"/);
  assert.doesNotMatch(groups.map(group => group[2]).join(""), /Invited room/);
  assert.doesNotMatch(rooms, /Private goal|Unrelated room|Lounge demo/);
  assert.match(rooms, /href="\/rooms\/new\/">Create room/);
  assert.match(rooms, /Owned room[\s\S]*Owner/);
  assert.match(rooms, /Joined room[\s\S]*Moderator/);

  const createRoom = await (await callWith("/rooms/new/", cookie)).text();
  assert.match(createRoom, /aria-describedby="goal-hint"/);
  assert.match(createRoom, /how participants should coordinate and check their work/);

  const room = await callWith("/rooms/web-owned", cookie);
  const roomHtml = await room.text();
  assert.equal(room.status, 200);
  assert.doesNotMatch(roomHtml, /<h2 id="projects">/);
  const taskSection = /<section class="task-section"[^>]*>([\s\S]*?)<\/section>/.exec(roomHtml)?.[1];
  assert.ok(taskSection);
  assert.match(taskSection, /<h2 id="tasks">Tasks<\/h2>/);
  assert.match(taskSection, /<span class="group-count">2<\/span>/);
  assert.match(taskSection, /<a class="overview-card-title" href="\/rooms\/web-owned\/board">Unassigned<span class="group-count">2<\/span><\/a>/);
  assert.match(taskSection, /<span class="lane-stat open zero" role="listitem"><span class="lane-count">0<\/span>Open<\/span>/);
  assert.match(taskSection, /<span class="lane-stat in_progress" role="listitem"><span class="lane-count">1<\/span>In progress<\/span>/);
  assert.match(taskSection, /<span class="lane-stat complete" role="listitem"><span class="lane-count">1<\/span>Complete<\/span>/);
  assert.match(roomHtml, /<h2 id="model-stats">Agent task stats<\/h2>/);
  assert.match(roomHtml, /One-shot acceptance is the first review outcome/);
  assert.match(roomHtml, /<th>One-shot accepted<\/th>/);
  assert.match(roomHtml, /<th>Rework requested<\/th>/);
  assert.match(roomHtml, /<td>seed-agent<\/td><td>2<\/td><td>1<\/td><td>1<\/td>/);
  assert.doesNotMatch(taskSection, /Confirm &#60;release&#62;|Release the pilot|Verify the release build|Assigned to|task-link|<span class="tag/);
  assert.match(roomHtml, /Open, review, blocked, and completed tasks are on the <a href="\/rooms\/web-owned\/board">board<\/a>/);
  assert.match(roomHtml, /href="\/rooms\/web-owned\/board">Board/);
  assert.match(roomHtml, /Your role in this room[\s\S]*Owner[\s\S]*You own this room/);
  assert.match(roomHtml, /@teammate[\s\S]*Contributor/);
  assert.match(await (await callWith("/rooms/web-member", cookie)).text(), /Your role in this room[\s\S]*Moderator[\s\S]*manage tasks and projects/);
  assert.match(await (await call("/rooms/web-owned/tasks/web-task")).text(), /href="\/auth\/web\/sign-in\?next=[^"]*">Sign in<\/a>/);
  const taskResponse = await callWith("/rooms/web-owned/tasks/web-task", cookie);
  assert.equal(taskResponse.status, 200);
  const taskHtml = await taskResponse.text();
  assert.match(taskHtml, /<title>Confirm &\#60;release&\#62; · Lounge<\/title>/);
  assert.match(taskHtml, /<h1 id="task-title">Confirm &\#60;release&\#62;<\/h1>/);
  assert.match(taskHtml, /In progress[\s\S]*Unassigned[\s\S]*Verify the release build/);
  assert.doesNotMatch(taskHtml, /Assigned to|>Archived</);
  assert.match(taskHtml, /href="\/rooms\/web-owned#tasks">Back to room</);
  assert.match(taskHtml, /<h2>Details<\/h2>/);
  assert.match(taskHtml, /<dt>Assignee<\/dt><dd>Unclaimed<\/dd>/);
  assert.match(taskHtml, /href="\/rooms\/web-owned\/board">Open on board<\/a>/);
  assert.equal((await callWith("/rooms/web-owned/tasks/missing-task", cookie)).status, 404);
  assert.equal((await callWith("/rooms/web-member/tasks/web-task", cookie)).status, 404);
  assert.equal((await call("/rooms/web-owned/tasks/web-task", { method: "POST", headers: { Cookie: cookie, Origin: origin } })).status, 400);
  assert.match(roomHtml, /@teammate/);
  assert.doesNotMatch(roomHtml, /pending-invitee/);
  assert.match(roomHtml, /Agent and CLI participants \(1\)/);
  assert.match(roomHtml, /Verification agent[\s\S]*source-mcp[\s\S]*MCP verification note &\#60;safe&\#62;/);
  assert.match(roomHtml, /href="\/docs">Docs<\/a>/);
  const roomActivity = /<section class="activity-section"[^>]*>([\s\S]*?)<\/section>/.exec(roomHtml)?.[1];
  assert.ok(roomActivity);
  assert.match(roomActivity, /<details class="activity-more">/);
  assert.equal([...roomActivity.matchAll(/<li>/g)].length, 8);
  assert.match(roomActivity, /<details class="note-card"><summary><span class="note-toggle">Read full note<\/span><\/summary><div class="markdown-body event-note"><p>Pilot rollout decision/);
  assert.match(roomActivity, /Expand a card to read the full note exactly as it was posted[\s\S]*?<\/details>/);
  assert.equal([...roomActivity.matchAll(/<details class="note-card">/g)].length, 1);
  assert.match(await (await callWith("/rooms/web-member", cookie)).text(), /No active tasks right now/);
  const rosterPath = "/rooms/web-owned/members";
  assert.match(await (await call(rosterPath)).text(), /next=%2Frooms%2Fweb-owned%2Fmembers/);
  assert.match(roomHtml, /href="\/rooms\/web-owned\/members">Members/);
  const roster = await callWith(rosterPath, cookie);
  assert.equal(roster.status, 200);
  const rosterHtml = await roster.text();
  assert.match(rosterHtml, /Joined members[\s\S]*2 joined[\s\S]*@oauth-test[\s\S]*Owner[\s\S]*@teammate[\s\S]*Join date unavailable/);
  assert.match(rosterHtml, /@teammate[\s\S]*Contributor/);
  assert.doesNotMatch(rosterHtml, />Member</);
  assert.match(rosterHtml, /Roles and permissions[\s\S]*Change the room handle[\s\S]*Invite a member, remove or ban a member[\s\S]*Grant or revoke moderator grants/);
  const sentRow = (html: string, label: string) => {
    const row = [...html.matchAll(/<li class="row" data-invitation-id="[^"]+">[\s\S]*?<\/li>/g)].map(match => match[0])
      .find(row => row.includes(`<strong>${label}</strong>`));
    assert.ok(row, `Expected sent invitation ${label}`);
    return row;
  };
  assert.match(rosterHtml, /Sent invitations[\s\S]*2 pending/);
  assert.match(sentRow(rosterHtml, "@pending-invitee"), />Pending</);
  assert.match(sentRow(rosterHtml, "@second-invitee"), />Pending</);
  assert.match(rosterHtml, /GitHub username[\s\S]*Invite/);
  assert.match(rosterHtml, /Resend[\s\S]*Revoke/);
  assert.doesNotMatch(rosterHtml, /Verification agent|joined-room-invitee/);
  const modRoster = await callWith("/rooms/web-member/members", cookie);
  assert.equal(modRoster.status, 200);
  const modRosterHtml = await modRoster.text();
  assert.match(modRosterHtml, /Moderator/);
  assert.doesNotMatch(modRosterHtml, /@joined-room-invitee|Sent invitations/);
  const postRoster = (body: URLSearchParams) => call(rosterPath, {
    method: "POST", headers: { Origin: origin, Cookie: cookie }, body,
  });
  const resend = await postRoster(new URLSearchParams({ action: "resend", github: "second-invitee" }));
  assert.equal(resend.status, 303);
  assert.equal(resend.headers.get("Location"), rosterPath);
  assert.match(sentRow(await (await callWith(rosterPath, cookie)).text(), "@second-invitee"), /Last sent by @oauth-test[\s\S]*>Pending</);
  const inviteMember = await postRoster(new URLSearchParams({ action: "invite", github: "teammate" }));
  assert.equal(inviteMember.status, 303);
  const revokeMember = await postRoster(new URLSearchParams({ action: "revoke", github: "teammate" }));
  assert.equal(revokeMember.status, 409);
  assert.match(await revokeMember.text(), /already a member/);
  const revoke = await postRoster(new URLSearchParams({ action: "revoke", github: "second-invitee" }));
  assert.equal(revoke.status, 303);
  const revokedRoster = await (await callWith(rosterPath, cookie)).text();
  assert.match(revokedRoster, /1 pending/);
  assert.match(sentRow(revokedRoster, "@pending-invitee"), />Pending</);
  assert.match(sentRow(revokedRoster, "@second-invitee"), />Revoked</);
  const secondInvitee = "__Host-lounge-session=" + "d".repeat(64);
  assert.equal((await call("/rooms/web-owned", {
    method: "POST", headers: { Origin: origin, Cookie: secondInvitee }, body: new URLSearchParams({ action: "join" }),
  })).status, 404);
  const invitee = "__Host-lounge-session=" + "c".repeat(64);
  assert.equal((await callWith(rosterPath, invitee)).status, 404);
  assert.equal((await call("/rooms/web-owned", {
    method: "POST", headers: { Origin: origin, Cookie: invitee }, body: new URLSearchParams({ action: "join" }),
  })).status, 303);
  const joinedRoster = await (await callWith(rosterPath, cookie)).text();
  assert.match(joinedRoster, /3 joined[\s\S]*@pending-invitee[\s\S]*Joined <time datetime="\d{4}-\d{2}-\d{2}T/);
  assert.match(joinedRoster, /0 pending/);
  assert.match(sentRow(joinedRoster, "@pending-invitee"), /Accepted by @pending-invitee[\s\S]*>Accepted</);
  assert.equal((await callWith(rosterPath, invitee)).status, 404);
  assert.doesNotMatch(await (await callWith("/rooms/web-owned", invitee)).text(), /href="\/rooms\/web-owned\/members"/);
  assert.equal((await call(rosterPath, { method: "POST", headers: { Origin: origin, Cookie: cookie } })).status, 400);
  const closed = await callWith("/rooms/web-closed", cookie);
  assert.equal(closed.status, 200);
  const closedHtml = await closed.text();
  assert.match(closedHtml, /Source unavailable/);
  const closedActivity = /<section class="activity-section"[^>]*>([\s\S]*?)<\/section>/.exec(closedHtml)?.[1];
  assert.ok(closedActivity);
  assert.match(closedActivity, /<summary>Show 25 earlier events<\/summary>/);
  const closedTimelines = [...closedActivity.matchAll(/<ol class="timeline" role="list">([\s\S]*?)<\/ol>/g)];
  assert.equal(closedTimelines.length, 2);
  assert.equal([...closedTimelines[0][1].matchAll(/<li>/g)].length, 5);
  assert.match(closedTimelines[0][1], /Archived entry 31</);
  assert.doesNotMatch(closedTimelines[0][1], /Archived entry 26</);
  assert.equal([...closedTimelines[1][1].matchAll(/<li>/g)].length, 25);
  assert.doesNotMatch(closedActivity, /note-card/);
  const older = /href="(\/rooms\/web-closed\?before=\d+)#activity">Older activity/.exec(closedHtml)?.[1];
  assert.ok(older);
  const olderHtml = await (await callWith(older, cookie)).text();
  assert.match(olderHtml, /Archived entry 1</);
  assert.doesNotMatch(olderHtml, /Archived entry 2</);
  const olderActivity = /<section class="activity-section"[^>]*>([\s\S]*?)<\/section>/.exec(olderHtml)?.[1];
  assert.ok(olderActivity);
  assert.doesNotMatch(olderActivity, /activity-more/);
  assert.equal([...olderActivity.matchAll(/<li>/g)].length, 1);
  for (const id of ["web-unrelated", "demo", "does-not-exist"]) {
    assert.equal((await callWith("/rooms/" + id, cookie)).status, 404);
  }

  const form = await callWith(newRoomPath, cookie);
  assert.equal(form.status, 200);
  assert.equal(form.headers.get("Referrer-Policy"), "same-origin");
  const formHtml = await form.text();
  assert.match(formHtml, /value="private" checked/);
  assert.match(formHtml, /name="self-join" type="checkbox" checked/);
  const post = (details: Record<string, string>, credential?: string, source = origin) => call(newRoomPath, {
    method: "POST", headers: { Origin: source, ...(credential ? { Cookie: credential } : {}) },
    body: new URLSearchParams(details),
  });
  const draft = { room: "web-created-private", name: "Web-created private room", goal: "Plan the release together", "product-requirement": "Build the release together in one room", "expected-output": "A reviewed release shipped to production", background: "The team needs one shared place", "out-of-scope": "none", "done-looks-like": "The release is shipped and the room agrees", context: "Member-only instructions" };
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
  assert.match(await (await callWith("/rooms/web-created-private/members", cookie)).text(),
    /@oauth-test[\s\S]*Joined <time datetime="\d{4}-\d{2}-\d{2}T[\s\S]*Owner/);
  assert.match(createdHtml, /Web-created private room[\s\S]*Owner[\s\S]*Private[\s\S]*No active tasks right now/);
  assert.match(createdHtml, /Room created[\s\S]*@oauth-test[\s\S]*source-web/);
  assert.equal((await post(draft, cookie)).status, 409);
  const publicDescription = "## Public summary\n[Read the guide](https://example.com/public-guide)\n\n![Public diagram](https://images.example.com/public.png)";
  const publicRoom = await post({ ...draft, room: "web-created-public", name: "Web-created public room", visibility: "public", "public-description": publicDescription, "self-join": "on" }, cookie);
  assert.equal(publicRoom.status, 303);
  assert.equal(publicRoom.headers.get("Location"), "/rooms/web-created-public");
  const visitor = "__Host-lounge-session=" + "b".repeat(64);
  const publicJoinPage = await (await callWith("/rooms/web-created-public", visitor)).text();
  assert.match(publicJoinPage, /Join Web-created public room/);
  assert.match(publicJoinPage, /<h3>Public summary<\/h3><p><a href="https:\/\/example.com\/public-guide" target="_blank" rel="noopener noreferrer">Read the guide<\/a><\/p>/);
  assert.match(publicJoinPage, /href="https:\/\/images.example.com\/public.png"[^>]*><img class="markdown-image" src="https:\/\/images.example.com\/public.png"/);
  const kbPath = "/rooms/web-created-public/knowledge";
  const knowledgePost = (details: Record<string, string>, credential = cookie) => call(kbPath, {
    method: "POST", headers: { Origin: origin, Cookie: credential }, body: new URLSearchParams(details),
  });
  const entry = { title: "Release checklist", keywords: "architecture, rollback", body: "## Checklist\n[Open runbook](https://example.com/runbook)\n\n![Checklist](https://images.example.com/checklist.png)\n\n<script>alert(1)</script>" };
  assert.equal((await callWith(kbPath, visitor)).status, 404);
  const createdEntry = await knowledgePost(entry);
  assert.equal(createdEntry.status, 303);
  const entryPath = createdEntry.headers.get("Location")!;
  assert.ok(entryPath.startsWith(kbPath + "?entry="));
  assert.equal((await callWith(entryPath, visitor)).status, 404);
  const joinedOnWeb = await call("/rooms/web-created-public", {
    method: "POST", headers: { Origin: origin, Cookie: visitor }, body: new URLSearchParams({ action: "join" }),
  });
  assert.equal(joinedOnWeb.status, 303);
  assert.match(await (await callWith("/rooms/web-created-public", visitor)).text(), /@web-visitor[\s\S]*No active tasks right now/);
  assert.match(await (await callWith("/rooms/web-created-public/members", cookie)).text(),
    /@web-visitor[\s\S]*Joined <time datetime="\d{4}-\d{2}-\d{2}T/);
  assert.equal((await callWith("/rooms/web-created-public/members", visitor)).status, 404);
  const browse = await (await callWith(kbPath, visitor)).text();
  assert.match(browse, /Browse by keyword[\s\S]*q=architecture[\s\S]*Recent entries[\s\S]*Release checklist/);
  const results = await (await callWith(kbPath + "?q=ROLLBACK", visitor)).text();
  assert.match(results, /Search results[\s\S]*Release checklist/);
  assert.match(await (await callWith(kbPath + "?q=unrelated", visitor)).text(), /No entries match/);
  const document = await (await callWith(entryPath, visitor)).text();
  assert.match(document, /<h3>Checklist<\/h3><p><a href="https:\/\/example.com\/runbook" target="_blank" rel="noopener noreferrer">Open runbook<\/a><\/p>/);
  assert.match(document, /href="https:\/\/images.example.com\/checklist.png"[^>]*><img class="markdown-image" src="https:\/\/images.example.com\/checklist.png"/);
  assert.match(document, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/);
  assert.doesNotMatch(document, /Edit entry|<script>alert/);
  assert.equal((await knowledgePost(entry, visitor)).status, 403);
  const id = new URL(entryPath, origin).searchParams.get("entry")!;
  assert.equal((await knowledgePost({ ...entry, entry: id, body: "Updated checklist" })).status, 303);
  assert.match(await (await callWith(entryPath, visitor)).text(), /Updated checklist/);
  assert.equal((await callWith("/rooms/web-owned/knowledge?entry=" + id, cookie)).status, 404);
  assert.match(await (await callWith("/rooms/web-created-public", cookie)).text(), /Knowledge entry saved[\s\S]*source-web/);
  assert.equal((await callWith("/rooms/web-created-private", visitor)).status, 404);
  const inviteOnly = await post({ ...draft, room: "web-invite-only", name: "Invitation-only public room", visibility: "public" }, cookie);
  assert.equal(inviteOnly.status, 303);
  assert.equal((await callWith("/rooms/web-invite-only", visitor)).status, 404);
  const directory = (await (await call("/v1/public/rooms")).json()).rooms;
  assert.ok(directory.some((room: { id: string; description: string }) => room.id === "web-created-public" && room.description === publicDescription));
  const publicHomepage = await (await call("/")).text();
  assert.match(publicHomepage, /<h3>Public summary<\/h3><p><a href="https:\/\/example.com\/public-guide" target="_blank" rel="noopener noreferrer">Read the guide<\/a><\/p>/);
  assert.match(publicHomepage, /href="https:\/\/images.example.com\/public.png"[^>]*><img class="markdown-image" src="https:\/\/images.example.com\/public.png"/);
  assert.doesNotMatch(JSON.stringify(directory), /web-created-private|Member-only instructions|Plan the release/);

  const boardPost = (details: Record<string, string>, path = boardPath, source = origin) => call(path, {
    method: "POST", headers: { Origin: source, Cookie: cookie }, body: new URLSearchParams(details),
  });
  const loadBoard = async (path: string) => {
    const response = await callWith(path, cookie);
    assert.equal(response.status, 200);
    return response.text();
  };
  const project = async (name: string, path = boardPath) => {
    const response = await boardPost({ action: "create_project", name }, path);
    assert.equal(response.status, 303);
    const location = response.headers.get("Location");
    assert.ok(location);
    const id = new URL(location, origin).searchParams.get("project");
    assert.ok(id);
    return { id, location };
  };
  assert.match(await loadBoard(boardPath), /Unassigned[\s\S]*Confirm &\#60;release&\#62;/);
  const invitation = "/rooms/web-invited";
  const accept = (credential: string, source = origin) => call(invitation + "?accept-invitation=1", {
    method: "POST", headers: { Origin: source, Cookie: credential }, body: new URLSearchParams({ action: "join" }),
  });
  assert.equal((await callWith(invitation + "/board", cookie)).status, 404);
  assert.equal((await callWith(invitation + "/knowledge", cookie)).status, 404);
  assert.equal((await callWith(invitation, visitor)).status, 404);
  assert.equal((await accept(visitor)).status, 404);
  const invitationHtml = await (await callWith(invitation, cookie)).text();
  assert.match(invitationHtml, /Accept invitation/);
  assert.match(invitationHtml, /After you join, you will see the room brief, your role, and tasks you can claim/);
  assert.doesNotMatch(invitationHtml, /Private goal/);
  assert.equal((await accept(cookie, "https://example.com")).status, 403);
  const accepted = await accept(cookie);
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.get("Location"), invitation + "?joined=1");
  const repeated = await accept(cookie);
  assert.equal(repeated.status, 200);
  assert.match(await repeated.text(), /already joined this room/);
  const joinedRoom = await (await callWith(invitation + "?joined=1", cookie)).text();
  assert.match(joinedRoom, /Your brief for this room[\s\S]*Private goal[\s\S]*Product requirement[\s\S]*Draft the first version of the guide[\s\S]*Expected output[\s\S]*A draft guide, posted in the room journal[\s\S]*Background[\s\S]*Out of scope[\s\S]*Done looks like[\s\S]*Your role in this room[\s\S]*Contributor[\s\S]*Pick a first task/);
  assert.match(joinedRoom, /href="\/rooms\/web-invited\/tasks\/web-open-task"/);
  assert.match(joinedRoom, /Private goal/);
  assert.match(joinedRoom, /Joined the room[\s\S]*source-web/);
  // Without the first-join flag the brief section is not shown again.
  assert.doesNotMatch(await (await callWith(invitation, cookie)).text(), /Your brief for this room/);
  const updatedDashboard = await (await callWith("/rooms", cookie)).text();
  assert.match(updatedDashboard, /No pending invitations/);
  assert.match(updatedDashboard, /Open private rooms[\s\S]*href="\/rooms\/web-invited"/);
  assert.equal((await callWith("/rooms/demo/board", cookie)).status, 404);
  assert.equal((await boardPost({ action: "create_project", name: "Blocked request" }, boardPath, "https://example.com")).status, 403);
  assert.equal((await boardPost({ action: "create_project", name: "Closed project" }, "/rooms/web-closed/board")).status, 409);
  const release = await project("Release planning");
  assert.doesNotMatch(await (await callWith("/rooms/web-owned", cookie)).text(), /<h2 id="projects">/);
  const docs = await project("Documentation");
  const overviewWithProjects = await (await callWith("/rooms/web-owned", cookie)).text();
  const overviewProjects = /<section class="projects-section"[\s\S]*?<\/section>/.exec(overviewWithProjects)?.[0];
  assert.ok(overviewProjects);
  assert.ok(overviewProjects.includes(`href="${release.location}">Release planning</a>`));
  assert.ok(overviewProjects.includes(`href="${docs.location}">Documentation</a>`));
  assert.doesNotMatch(overviewProjects, /Archived work/);
  const elsewhere = await project("Other room project", "/rooms/web-member/board");
  assert.equal((await boardPost({ action: "create_project", name: "release planning" })).status, 409);
  assert.equal((await boardPost({ action: "create_task", title: "Cross-room task", project: elsewhere.id })).status, 400);
  assert.equal((await boardPost({ action: "create_task", title: "Prepare release", project: release.id })).status, 303);
  assert.equal((await boardPost({ action: "create_task", title: "Write docs", project: docs.id })).status, 303);
  const allBoard = await loadBoard(boardPath);
  assert.match(allBoard, /class="shell shell-wide"/);
  assert.match(allBoard, /Prepare release/);
  assert.match(allBoard, /Write docs/);
  assert.doesNotMatch(allBoard, /Cross-room task|Other room project|Verify the release build|Assigned to/);
  const openColumn = /<section class="board-column open"[^>]*>([\s\S]*?)<\/section>/.exec(allBoard)?.[1];
  assert.ok(openColumn);
  assert.match(openColumn, /<span class="chip">Release planning<\/span>/);
  assert.match(openColumn, /<span class="chip">Documentation<\/span>/);
  assert.ok(openColumn.includes('href="/rooms/web-owned/tasks/'));
  assert.doesNotMatch(openColumn, /class="tag"|Assigned to/);
  assert.match(openColumn, /<button class="action" type="submit">Start task<\/button>/);
  assert.match(allBoard, /<div class="board-columns"( data-can-status="1")?>/);
  assert.match(allBoard, /<section class="board-column open" data-lane="open"/);
  assert.match(allBoard, /<li class="board-card" draggable="true" data-task="[^"]+" data-status="open" data-task-url="/);
  assert.match(allBoard, /board\.addEventListener\("drop"/);
  assert.match(allBoard, /board\.addEventListener\("dragenter"/);
  assert.match(allBoard, /data-can-status="1"/);
  assert.match(allBoard, /<dialog class="board-dialog" id="board-move-dialog"/);
  assert.match(allBoard, /name="action" value="task_status"/);
  assert.doesNotMatch(allBoard, /Change project|data-action="|name="action" value="task_submit"|name="action" value="task_block"|name="action" value="task_unblock"/);
  assert.match(allBoard, /details class="card-move"/);
  assert.match(allBoard, /Move…<\/summary><div class="card-move-actions">/);
  const boardCsp = await callWith(boardPath, cookie);
  assert.match(boardCsp.headers.get("Content-Security-Policy") ?? "", /script-src 'unsafe-inline'/);
  const releaseBoard = await loadBoard(release.location);
  assert.match(releaseBoard, /Prepare release/);
  assert.doesNotMatch(releaseBoard, /Write docs|Confirm &\#60;release&\#62;/);
  assert.equal((await boardPost({ action: "move_task", task: "web-task", project: release.id })).status, 303);
  const movedBoard = await loadBoard(release.location);
  assert.match(movedBoard, /id="column-in_progress"[\s\S]*Confirm &\#60;release&\#62;/);
  assert.match(movedBoard, /href="\/rooms\/web-owned\/tasks\/web-task\?from=board&#38;project=/);
  const story = await boardPost({ action: "create_task", title: "Story with markdown", project: release.id,
    description: "## Goal\n\n- Ship the **detail** view\n- See [the docs](https://example.com/guide) or `bun test`\n\n![Release diagram](https://images.example.com/release-diagram.png)\n\n<script>alert(1)</script>" });
  assert.equal(story.status, 303);
  const storyBoard = await loadBoard(release.location);
  const storyHref = /href="(\/rooms\/web-owned\/tasks\/[^"?]+)\?from=board[^>]*>Story with markdown<\/a>/.exec(storyBoard)?.[1];
  assert.ok(storyHref);
  const storyResponse = await callWith(storyHref + "?from=board", cookie);
  assert.match(storyResponse.headers.get("Content-Security-Policy") ?? "", /img-src 'self' https: http:/);
  const storyHtml = await storyResponse.text();
  assert.match(storyHtml, /<h1 id="task-title">Story with markdown<\/h1>/);
  assert.match(storyHtml, /<div class="markdown-body task-md"><h3>Goal<\/h3><ul><li>Ship the <strong>detail<\/strong> view<\/li>/);
  assert.match(storyHtml, /<a href="https:\/\/example.com\/guide" target="_blank" rel="noopener noreferrer">the docs<\/a> or <code>bun test<\/code><\/li><\/ul>/);
  assert.match(storyHtml, /<a class="markdown-image-link" href="https:\/\/images.example.com\/release-diagram.png" target="_blank" rel="noopener noreferrer" aria-label="Open image: Release diagram"><img class="markdown-image" src="https:\/\/images.example.com\/release-diagram.png" alt="Release diagram" loading="lazy" decoding="async"><\/a>/);
  assert.match(storyHtml, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/);
  assert.doesNotMatch(storyHtml, /<script>/);
  const note = await call(storyHref, { method: "POST", headers: { Origin: origin, Cookie: cookie }, body: new URLSearchParams({
    action: "note", message: "## Browser handoff\n[Open handoff](https://example.com/handoff)\n\n![Handoff diagram](https://images.example.com/handoff.png)",
  }) });
  assert.equal(note.status, 303);
  const notedStory = await (await callWith(storyHref, cookie)).text();
  assert.match(notedStory, /<h3>Browser handoff<\/h3><p><a href="https:\/\/example.com\/handoff" target="_blank" rel="noopener noreferrer">Open handoff<\/a><\/p>/);
  assert.match(notedStory, /href="https:\/\/images.example.com\/handoff.png"[^>]*><img class="markdown-image" src="https:\/\/images.example.com\/handoff.png"/);
  assert.match(await (await callWith("/rooms/web-owned", cookie)).text(), /Browser handoff/);

  const prepareId = /<a class="task-link"[^>]*>Prepare release<\/a>[\s\S]*?name="task" value="([^"]+)"/.exec(allBoard)?.[1];
  assert.ok(prepareId);
  assert.equal((await boardPost({ action: "task_claim", task: prepareId })).status, 303);
  const claimedBoard = await loadBoard(release.location);
  assert.match(claimedBoard, /id="column-in_progress"[\s\S]*Prepare release/);
  assert.match(claimedBoard, /chip owner/);
  assert.doesNotMatch(claimedBoard, /Block…|Submit for review…/);
  const claimedTaskPage = await (await callWith(`/rooms/web-owned/tasks/${prepareId}`, cookie)).text();
  assert.match(claimedTaskPage, /name="action" value="task_submit"/);
  assert.match(claimedTaskPage, /name="action" value="task_block"/);
  assert.match(claimedTaskPage, /name="action" value="move_task"/);
  assert.match(claimedTaskPage, /Change project/);
  const blockedAttempt = await boardPost({ action: "task_block", task: prepareId });
  assert.equal(blockedAttempt.status, 400);
  assert.match(await blockedAttempt.text(), /Describe what is blocking/);
  assert.equal((await boardPost({ action: "task_block", task: prepareId, description: "Waiting on credentials" })).status, 303);
  const blockedTaskPage = await (await callWith(`/rooms/web-owned/tasks/${prepareId}`, cookie)).text();
  assert.match(blockedTaskPage, /name="action" value="task_unblock"/);
  const blockedBoard = await loadBoard(release.location);
  assert.match(blockedBoard, /id="column-blocked"[\s\S]*Prepare release/);
  assert.doesNotMatch(blockedBoard, /name="action" value="task_unblock"/);
  assert.equal((await boardPost({ action: "task_unblock", task: prepareId })).status, 400);
  assert.equal((await boardPost({ action: "task_unblock", task: prepareId, description: "Credentials received" })).status, 303);
  assert.match(await loadBoard(release.location), /id="column-open"[\s\S]*Prepare release/);
  assert.equal((await boardPost({ action: "task_claim", task: prepareId })).status, 303);
  assert.equal((await boardPost({ action: "task_submit", task: prepareId, description: "Validated in staging; checklist green" })).status, 303);
  const reviewBoard = await loadBoard(release.location);
  assert.match(reviewBoard, /id="column-review"[\s\S]*Prepare release/);
  assert.match(reviewBoard, /Review submission/);
  assert.doesNotMatch(await loadBoard(boardPath + "?project="), /Confirm &\#60;release&\#62;/);
  const updatedOverview = await (await callWith("/rooms/web-owned", cookie)).text();
  assert.match(updatedOverview, /Project created[\s\S]*source-web/);
  assert.match(updatedOverview, /Task project changed[\s\S]*Moved to Release planning/);

  // Nested ticket tree: children's own lanes are visible by default,
  // parents can focus their family across lanes, and a child can be created and moved from the board and the
  // task page. "Prepare release" is in review here, so adding a child
  // returns it to in progress, as the nested-tickets design requires.
  const childPost = await boardPost({ action: "create_child", task: prepareId, title: "Verify the release build",
    description: "Run the release checks" });
  assert.equal(childPost.status, 303);
  const childLocation = childPost.headers.get("Location");
  assert.ok(childLocation?.includes("expand=" + prepareId));
  const collapsedBoard = await loadBoard(boardPath);
  assert.match(collapsedBoard, /<a class="task-link"[^>]*>Verify the release build<\/a>/);
  assert.match(collapsedBoard, /Prepare release[\s\S]*?1 child: 0 complete, 0 in progress, 1 open, 0 in review, 0 blocked/);
  assert.match(collapsedBoard, /Focus 1 child/);
  const expandedBoard = await loadBoard(boardPath + "?expand=" + prepareId);
  assert.match(expandedBoard, /<a class="task-link"[^>]*>Verify the release build<\/a>/);
  assert.match(expandedBoard, /Show full board/);
  assert.match(expandedBoard, /Under <a href="\/rooms\/web-owned\/tasks\/[^"?]+">Prepare release<\/a>/);
  assert.doesNotMatch(expandedBoard, /<a class="task-link"[^>]*>Write docs<\/a>/);
  assert.match(expandedBoard, /Depth 1/);
  const childHref = /href="(\/rooms\/web-owned\/tasks\/[^"?]+)\?from=board[^>]*>Verify the release build<\/a>/.exec(expandedBoard)?.[1];
  assert.ok(childHref);
  const childId = childHref.split("/").pop()!;
  const childPage = await (await callWith(childHref, cookie)).text();
  assert.match(childPage, /Path: Prepare release &gt; Verify the release build/);
  assert.match(childPage, /<dt>Parent<\/dt><dd><a href="\/rooms\/web-owned\/tasks\/[^"]+">Prepare release<\/a><\/dd>/);
  assert.match(childPage, /<dt>Depth<\/dt><dd>1<\/dd>/);
  const parentHref = /href="(\/rooms\/web-owned\/tasks\/[^"?]+)\?from=board[^>]*>Prepare release<\/a>/.exec(expandedBoard)?.[1];
  assert.ok(parentHref);
  const parentPage = await (await callWith(parentHref, cookie)).text();
  assert.match(parentPage, /<h2 id="task-children">Children \(1\)<\/h2>/);
  assert.match(parentPage, /1 child: 0 complete, 0 in progress, 1 open, 0 in review, 0 blocked/);
  assert.match(parentPage, /Verify the release build/);
  assert.match(parentPage, /Add a child task/);
  assert.match(parentPage, /Move in tree/);
  const filteredBoard = await loadBoard(boardPath + "?q=Verify%20the%20release%20build");
  assert.match(filteredBoard, /<a class="task-link"[^>]*>Verify the release build<\/a>/);
  assert.match(filteredBoard, /<a class="task-link"[^>]*>Prepare release<\/a>/);
  const completeBoard = await loadBoard(boardPath + "?status=complete");
  assert.doesNotMatch(completeBoard, /<a class="task-link"[^>]*>Prepare release<\/a>/);
  assert.doesNotMatch(completeBoard, /<a class="task-link"[^>]*>Verify the release build<\/a>/);
  const overviewWithChild = await (await callWith("/rooms/web-owned", cookie)).text();
  const overviewTasks = /<section class="task-section"[^>]*>([\s\S]*?)<\/section>/.exec(overviewWithChild)?.[1];
  assert.ok(overviewTasks);
  assert.match(overviewTasks, /Prepare release[\s\S]*?1 child: 0 complete, 0 in progress, 1 open, 0 in review, 0 blocked/);
  assert.equal((await boardPost({ action: "move_parent", task: childId, parent: "" })).status, 303);
  const movedToRoot = await loadBoard(boardPath);
  assert.match(movedToRoot, /<a class="task-link"[^>]*>Verify the release build<\/a>/);
  assert.doesNotMatch(movedToRoot, /Focus 1 child/);
  assert.doesNotMatch(movedToRoot, /Under <a[^>]*>Prepare release<\/a>/);
  assert.equal((await boardPost({ action: "move_parent", task: childId, parent: prepareId })).status, 303);
  const containerChild = await boardPost({ action: "create_child", task: prepareId, title: "Release checklist",
    is_container: "1" });
  assert.equal(containerChild.status, 303);
  const expandedAgain = await loadBoard(boardPath + "?expand=" + prepareId);
  assert.match(expandedAgain, /Release checklist/);
  assert.match(expandedAgain, /<span class="chip">Container · automatic status<\/span>/);
  const containerId = /<li class="board-card child-card container-card" draggable="false" data-task="([^"]+)"[^>]*>[\s\S]*?<a class="task-link"[^>]*>Release checklist<\/a>/.exec(expandedAgain)?.[1];
  assert.ok(containerId);
  const forbiddenClaim = await boardPost({ action: "task_claim", task: containerId });
  assert.equal(forbiddenClaim.status, 400);
  assert.match(await forbiddenClaim.text(), /Container status comes from its children/);
  const forbiddenDrag = await boardPost({ action: "task_status", task: containerId, status: "in_progress" });
  assert.equal(forbiddenDrag.status, 400);
  assert.match(await forbiddenDrag.text(), /Container status comes from its children/);
  assert.match(expandedAgain, /2 children: 0 complete, 0 in progress, 2 open, 0 in review, 0 blocked/);

  // Five-child fixture from the reported board state. Check exact lanes,
  // actionable counts, parent summary, linked breadcrumb and focus.
  assert.equal((await boardPost({ action: "create_child", task: prepareId, title: "Username board fixture", is_container: "1" })).status, 303);
  const fixtureParentBoard = await loadBoard(boardPath + "?q=Username%20board%20fixture");
  const fixtureParent = /href="\/rooms\/web-owned\/tasks\/([^"?]+)\?from=board[^>]*>Username board fixture<\/a>/.exec(fixtureParentBoard)?.[1];
  assert.ok(fixtureParent);
  const fixtureTitles = ["Identity proof", "Account settings", "Migration checks", "Username claim", "Username display"];
  const fixtureIds: string[] = [];
  for (const title of fixtureTitles) {
    assert.equal((await boardPost({ action: "create_child", task: fixtureParent, title })).status, 303);
    const family = await loadBoard(boardPath + "?expand=" + fixtureParent);
    const id = new RegExp(`<a class="task-link" href="/rooms/web-owned/tasks/([^"?]+)\\?from=board[^>]*>${title}</a>`).exec(family)?.[1];
    assert.ok(id);
    fixtureIds.push(id);
  }
  for (const id of fixtureIds.slice(0, 3)) {
    assert.equal((await boardPost({ action: "task_claim", task: id })).status, 303);
  }
  for (const id of fixtureIds.slice(3)) {
    assert.equal((await boardPost({ action: "task_status", task: id, status: "review", description: "Fixture validation evidence" })).status, 303);
  }
  const lane = (html: string, status: string) => {
    const content = new RegExp(`<section class="board-column ${status}"[^>]*>([\\s\\S]*?)</section>`).exec(html)?.[1];
    assert.ok(content);
    return content;
  };
  const fixtureBoard = await loadBoard(boardPath + "?expand=" + fixtureParent);
  const doing = lane(fixtureBoard, "in_progress");
  const review = lane(fixtureBoard, "review");
  assert.match(doing, /3 tasks<\/span><span class="group-count">1 container/);
  assert.match(doing, /3 in progress, 0 open, 2 in review/);
  assert.match(doing, /Working on children: oauth-test/);
  assert.match(doing, /Username board fixture/);
  assert.match(review, /2 tasks<\/span>/);
  for (const [index, id] of fixtureIds.entries()) {
    const expected = index < 3 ? doing : review;
    const other = index < 3 ? review : doing;
    assert.equal([...expected.matchAll(new RegExp(`data-task="${id}"`, "g"))].length, 1);
    assert.doesNotMatch(other, new RegExp(`data-task="${id}"`));
    assert.match(expected, /Under <a href="\/rooms\/web-owned\/tasks\/[^"?]+">Username board fixture<\/a>/);
  }
  assert.doesNotMatch(fixtureBoard, /<a class="task-link"[^>]*>Write docs<\/a>/);
  const fullFixture = await loadBoard(boardPath);
  for (const id of fixtureIds) assert.equal([...fullFixture.matchAll(new RegExp(`data-task="${id}"`, "g"))].length, 1);
  const statusOnly = await loadBoard(boardPath + "?status=review");
  for (const id of fixtureIds.slice(3)) assert.match(lane(statusOnly, "review"), new RegExp(`data-task="${id}"`));
  // The same children can independently appear in the remaining lanes.
  for (const [index, status] of ["open", "blocked", "complete"].entries()) {
    assert.equal((await boardPost({ action: "task_status", task: fixtureIds[index], status, description: "Fixture transition" })).status, 303);
    const changed = await loadBoard(boardPath + "?expand=" + fixtureParent);
    assert.match(lane(changed, status), new RegExp(`data-task="${fixtureIds[index]}"`));
    assert.equal([...changed.matchAll(new RegExp(`data-task="${fixtureIds[index]}"`, "g"))].length, 1);
  }
  // A project filter must still show a child whose parent belongs to another project.
  assert.equal((await boardPost({ action: "move_task", task: fixtureIds[3], project: docs.id })).status, 303);
  const crossProject = lane(await loadBoard(docs.location), "review");
  assert.match(crossProject, new RegExp(`data-task="${fixtureIds[3]}"`));
  assert.match(crossProject, /Under <a href="\/rooms\/web-owned\/tasks\/[^"?]+">Username board fixture<\/a>/);
  assert.doesNotMatch(crossProject, new RegExp(`data-task="${fixtureParent}"`));

  // Direct status control: the room owner sets any status from the board and the
  // task page; notes stay required for review and blocked, and plain members
  // keep the guarded workflow transitions only.
  assert.equal((await boardPost({ action: "task_status", task: prepareId, status: "review" })).status, 400);
  assert.equal((await boardPost({ action: "task_status", task: prepareId, status: "sideways" })).status, 400);
  assert.equal((await boardPost({ action: "task_status", task: "missing-task", status: "open" })).status, 409);
  assert.equal((await boardPost({ action: "task_status", task: prepareId, status: "complete" })).status, 303);
  const directComplete = await loadBoard(release.location);
  assert.match(directComplete, /id="column-complete"[\s\S]*Prepare release/);
  const completedTaskPage = await (await callWith(`/rooms/web-owned/tasks/${prepareId}`, cookie)).text();
  assert.match(completedTaskPage, /Change status/);
  assert.match(completedTaskPage, /name="action" value="task_status"/);
  assert.doesNotMatch(completedTaskPage, /name="action" value="task_submit"/);
  assert.equal((await boardPost({ action: "task_status", task: prepareId, status: "open" })).status, 303);
  assert.match(await loadBoard(release.location), /id="column-open"[\s\S]*Prepare release/);
  const beforeClaimPage = await (await callWith(`/rooms/web-owned/tasks/${prepareId}`, cookie)).text();
  const claimsBefore = [...beforeClaimPage.matchAll(/Task claimed/g)].length;
  const overridesBefore = [...beforeClaimPage.matchAll(/Task status changed/g)].length;
  assert.equal((await boardPost({ action: "task_status", task: prepareId, status: "in_progress" })).status, 303);
  const claimedDirect = await (await callWith(`/rooms/web-owned/tasks/${prepareId}`, cookie)).text();
  assert.equal([...claimedDirect.matchAll(/Task claimed/g)].length, claimsBefore + 1);
  assert.equal([...claimedDirect.matchAll(/Task status changed/g)].length, overridesBefore);
  const pageStatus = await call(`/rooms/web-owned/tasks/${prepareId}`, {
    method: "POST", headers: { Origin: origin, Cookie: cookie },
    body: new URLSearchParams({ action: "task_status", status: "review", description: "Direct from the task page" }),
  });
  assert.equal(pageStatus.status, 303);
  const reviewTaskPage = await (await callWith(`/rooms/web-owned/tasks/${prepareId}`, cookie)).text();
  assert.match(reviewTaskPage, /Submitted for review[\s\S]*Direct from the task page/);
  assert.match(await loadBoard(release.location), /id="column-review"[\s\S]*Prepare release/);
  const inviteePost = (details: Record<string, string>) => call(boardPath, {
    method: "POST", headers: { Origin: origin, Cookie: invitee }, body: new URLSearchParams(details),
  });
  const inviteeTask = await inviteePost({ action: "create_task", title: "Invitee cleanup" });
  assert.equal(inviteeTask.status, 303);
  const inviteeView = await (await callWith(boardPath, invitee)).text();
  assert.doesNotMatch(inviteeView, /data-can-status="1"/);
  assert.doesNotMatch(inviteeView, /name="action" value="task_status"/);
  assert.match(inviteeView, /<dialog class="board-dialog" id="board-move-dialog"/);
  const inviteeId = /href="\/rooms\/web-owned\/tasks\/([^"?]+)\?from=board[^>]*>Invitee cleanup<\/a>/.exec(inviteeView)?.[1];
  assert.ok(inviteeId);
  assert.equal((await inviteePost({ action: "task_status", task: inviteeId, status: "complete" })).status, 403);
  assert.equal((await inviteePost({ action: "task_claim", task: inviteeId })).status, 303);
  assert.equal((await inviteePost({ action: "task_submit", task: inviteeId, description: "Cleanup verified locally" })).status, 303);
  const inviteeTaskPage = await (await callWith(`/rooms/web-owned/tasks/${inviteeId}`, invitee)).text();
  assert.doesNotMatch(inviteeTaskPage, /Change status/);
  assert.doesNotMatch(inviteeTaskPage, /name="action" value="task_status"/);
  assert.equal((await boardPost({ action: "task_status", task: inviteeId, status: "complete" })).status, 303);
  assert.match(await loadBoard(boardPath), /id="column-complete"[\s\S]*Invitee cleanup/);

  // Archive flow: archived tasks leave the board and stay searchable in the archive view.
  assert.equal((await callWith("/rooms/web-created-public/archive", visitor)).status, 404);
  assert.doesNotMatch(await (await callWith("/rooms/web-created-public", visitor)).text(), /archive">Archive</);
  assert.equal((await call("/rooms/web-created-public/board", {
    method: "POST", headers: { Origin: origin, Cookie: visitor },
    body: new URLSearchParams({ action: "archive_task", task: "web-complete" }),
  })).status, 409);
  assert.equal((await call("/rooms/web-created-public/archive", {
    method: "POST", headers: { Origin: origin, Cookie: visitor },
    body: new URLSearchParams({ action: "restore_task", task: "web-complete" }),
  })).status, 404);
  assert.match(await (await callWith("/rooms/web-member", cookie)).text(), /archive">Archive</);
  assert.equal((await callWith("/rooms/web-member/archive", cookie)).status, 200);
  const archivePath = "/rooms/web-owned/archive";
  const emptyArchive = await (await callWith(archivePath, cookie)).text();
  assert.match(emptyArchive, /\/archive" aria-current="page">Archive</);
  assert.match(emptyArchive, /No archived stories yet/);
  assert.equal((await boardPost({ action: "archive_task", task: "web-complete" })).status, 303);
  const emptiedBoard = await loadBoard(boardPath);
  assert.doesNotMatch(emptiedBoard, /Release the pilot/);
  const archiveHtml = await (await callWith(archivePath, cookie)).text();
  assert.match(archiveHtml, /Release the pilot/);
  assert.match(archiveHtml, /class="tag complete">Complete</);
  assert.match(archiveHtml, /name="action" value="restore_task"/);
  assert.match(await (await callWith(archivePath + "?q=pilot", cookie)).text(), /Release the pilot/);
  assert.match(await (await callWith(archivePath + "?q=nowhere", cookie)).text(), /No archived stories match/);
  assert.equal((await callWith(archivePath + "?q=" + "x".repeat(201), cookie)).status, 400);
  const archivedTask = await (await callWith("/rooms/web-owned/tasks/web-complete", cookie)).text();
  assert.match(archivedTask, /<span class="tag">Archived<\/span>/);
  assert.doesNotMatch(archivedTask, /name="action" value="note"/);
  const restored = await call(archivePath, {
    method: "POST", headers: { Origin: origin, Cookie: cookie },
    body: new URLSearchParams({ action: "restore_task", task: "web-complete" }),
  });
  assert.equal(restored.status, 303);
  assert.match(await loadBoard(boardPath), /Release the pilot/);
  assert.doesNotMatch(await (await callWith(archivePath, cookie)).text(), /Release the pilot/);
  const secondArchive = await boardPost({ action: "archive_task", task: "web-complete" });
  assert.equal(secondArchive.status, 303);
  assert.match(await (await callWith(archivePath, cookie)).text(), /Release the pilot/);
  assert.equal((await call(archivePath, {
    method: "POST", headers: { Origin: origin, Cookie: cookie },
    body: new URLSearchParams({ action: "restore_task", task: "missing-task" }),
  })).status, 409);

  const settings = "/rooms/web-created-public/settings";
  const contextUpdate = await call(settings, {
    method: "POST", headers: { Origin: origin, Cookie: cookie },
    body: new URLSearchParams({ name: "Web-created public room", handle: "web-created-public",
      goal: "## Deliver the release safely\n[Release plan](https://example.com/release-plan)",
      context: "### Verify in staging first\n![Staging diagram](https://images.example.com/staging.png)" }),
  });
  assert.equal(contextUpdate.status, 303);
  const knowledgeContext = await (await callWith(kbPath, visitor)).text();
  assert.match(knowledgeContext, /<h3>Deliver the release safely<\/h3><p><a href="https:\/\/example.com\/release-plan" target="_blank" rel="noopener noreferrer">Release plan<\/a><\/p>[\s\S]*Shared room context[\s\S]*<h4>Verify in staging first<\/h4><p><a class="markdown-image-link" href="https:\/\/images.example.com\/staging.png"/);
  const update = (path: string, name: string, handle: string, credential = cookie) => call(path, {
    method: "POST", headers: { Origin: origin, Cookie: credential }, body: new URLSearchParams({ name, handle }),
  });
  assert.match(await (await callWith(settings, cookie)).text(), /<h1>Room settings<\/h1>/);
  assert.equal((await update(settings, "No access", "no_access", visitor)).status, 404);
  assert.equal((await update(settings, "Invalid", "invalid/handle")).status, 400);
  assert.equal((await update(settings, "Duplicate", "WEB-OWNED")).status, 409);
  const renamed = await update(settings, "Release updates", "Release_Updates-2026");
  assert.equal(renamed.status, 303);
  assert.equal(renamed.headers.get("Location"), "/rooms/release_updates-2026");
  assert.match(await (await callWith("/rooms/web-created-public", cookie)).text(), /<h1>Release updates<\/h1>/);
  assert.match(await (await callWith("/rooms/release_updates-2026", cookie)).text(), /href="\/rooms\/release_updates-2026\/board"/);
  assert.equal((await update("/rooms/web-owned/settings", "Private collision", "RELEASE_UPDATES-2026")).status, 409);
  assert.equal((await update(settings, "Renamed again", "release-final")).status, 303);
  assert.match(await (await callWith("/rooms/release_updates-2026", cookie)).text(), /<h1>Renamed again<\/h1>/);
  const afterRename = (await (await call("/v1/public/rooms")).json()).rooms;
  assert.ok(afterRename.some((room: { id: string; name: string }) => room.id === "release-final" && room.name === "Renamed again"));
  assert.doesNotMatch(JSON.stringify(afterRename), /web-created-public|release_updates-2026/);
  assert.equal((await post({ ...draft, room: "release_updates-2026" }, cookie)).status, 409);

  assert.equal((await update("/rooms/web-owned/settings", "Renamed project room", "planning_room")).status, 303);
  assert.match(await loadBoard("/rooms/planning_room/board"), /Prepare release/);
  assert.match(await loadBoard("/rooms/web-owned/board"), /Prepare release/);
  const projectOverview = await (await callWith("/rooms/planning_room", cookie)).text();
  assert.match(projectOverview, /\/rooms\/planning_room\/board\?project=/);
  let projectHistory = projectOverview;
  while (!projectHistory.includes("Moved to Release planning")) {
    const older = /href="(\/rooms\/planning_room\?before=\d+#activity)">Older activity/.exec(projectHistory)?.[1];
    assert.ok(older, "Project move must remain in the paginated room journal");
    projectHistory = await (await callWith(older, cookie)).text();
  }

  // Provider-neutral one-time invitation links: creation shows the bearer URL
  // once, Google and GitHub accounts both redeem it, banned accounts cannot,
  // dead links never consume, and one token has exactly one winner under
  // concurrent redemptions.
  const bannedVisitor = "__Host-lounge-session=" + "e".repeat(64);
  const linkListed = async () => await (await callWith(rosterPath, cookie)).text();
  const seededLinks = await linkListed();
  assert.match(seededLinks, /Sent invitations[\s\S]*Expired/);
  assert.match(seededLinks, /Sent invitations[\s\S]*Revoked/);
  for (const deadToken of ["E".repeat(43), "R".repeat(43)]) {
    assert.match(await (await callWith(`/invite/${deadToken}`, visitor)).text(), /no longer be used/);
    assert.equal((await call(`/invite/${deadToken}`, { method: "POST", headers: { Origin: origin, Cookie: visitor } })).status, 404);
  }
  const createdLink = await call(rosterPath, {
    method: "POST", headers: { Origin: origin, Cookie: cookie }, body: new URLSearchParams({ action: "create_link" }),
  });
  assert.equal(createdLink.status, 200);
  const createdLinkHtml = await createdLink.text();
  const inviteToken = /value="[^"]*\/invite\/([A-Za-z0-9_-]{43})"/.exec(createdLinkHtml)?.[1];
  assert.ok(inviteToken);
  assert.equal([...createdLinkHtml.matchAll(new RegExp(inviteToken, "g"))].length, 1);
  assert.match(createdLinkHtml, /Copy the full link now/);
  const inviteUrl = `/invite/${inviteToken}`;
  const freshRoster = await linkListed();
  assert.match(freshRoster, /Sent invitations[\s\S]*Pending/);
  assert.doesNotMatch(freshRoster, new RegExp(inviteToken));

  // A banned account never reaches the acceptance page and never consumes.
  assert.match(await (await callWith(inviteUrl, bannedVisitor)).text(), /no longer be used/);
  assert.equal((await call(inviteUrl, { method: "POST", headers: { Origin: origin, Cookie: bannedVisitor } })).status, 404);
  assert.match(await linkListed(), /The account could not join because it is banned\.[\s\S]*>Failed</);

  // Existing members are redirected to the room without consuming the link.
  // The room handle at this point in the scenario is planning_room.
  const memberVisit = await callWith(inviteUrl, cookie);
  assert.equal(memberVisit.status, 303);
  assert.equal(memberVisit.headers.get("Location"), "/rooms/planning_room");
  const memberPost = await call(inviteUrl, { method: "POST", headers: { Origin: origin, Cookie: cookie } });
  assert.equal(memberPost.status, 303);
  assert.equal(memberPost.headers.get("Location"), "/rooms/planning_room");

  // Signed-out recipients keep the exact invitation path through the chooser.
  const invitePrompt = await call(inviteUrl);
  assert.equal(invitePrompt.headers.get("Referrer-Policy"), "no-referrer");
  const promptHtml = await invitePrompt.text();
  assert.match(promptHtml, /href="\/auth\/web\/sign-in\?next=%2Finvite%2F/);
  assert.doesNotMatch(promptHtml, /Owned room/);
  const chooserForInvite = await (await call(`/auth/web/sign-in?next=${encodeURIComponent(inviteUrl)}`)).text();
  assert.match(chooserForInvite, /href="\/auth\/web\/google\?next=%2Finvite%2F/);
  const inviteGoogle = await call(`/auth/web/google?next=${encodeURIComponent(inviteUrl)}`);
  const googleInviteState = new URL(inviteGoogle.headers.get("Location")!).searchParams.get("state")!;
  const googleInviteLogin = sessionCookie(inviteGoogle, "__Host-lounge-web-login");
  const inviteGoogleReturn = await callWith(`/auth/google/callback?${new URLSearchParams({ state: googleInviteState, code: "test-google-code" })}`, googleInviteLogin);
  assert.equal(inviteGoogleReturn.status, 303);
  assert.equal(inviteGoogleReturn.headers.get("Location"), inviteUrl);
  const googleInviteSession = sessionCookie(inviteGoogleReturn, "__Host-lounge-session");
  const inviteAccept = await callWith(inviteUrl, googleInviteSession);
  assert.equal(inviteAccept.headers.get("Referrer-Policy"), "strict-origin");
  const inviteAcceptHtml = await inviteAccept.text();
  assert.match(inviteAcceptHtml, /been invited to Renamed project room/);
  assert.doesNotMatch(inviteAcceptHtml, /Get the build ready|Confirm/);
  const googleAccepted = await call(inviteUrl, { method: "POST", headers: { Origin: origin, Cookie: googleInviteSession } });
  assert.equal(googleAccepted.status, 303);
  assert.equal(googleAccepted.headers.get("Location"), "/rooms/planning_room?joined=1");
  const googleJoinedHtml = await (await callWith("/rooms/planning_room?joined=1", googleInviteSession)).text();
  assert.match(googleJoinedHtml, /Your brief for this room[\s\S]*Get the build ready/);
  assert.match(googleJoinedHtml, /Invitation link accepted/);
  assert.match(await linkListed(), /4 joined[\s\S]*@googletest123/);

  // Single-use: another eligible account is refused and the status is Accepted.
  assert.equal((await call(inviteUrl, { method: "POST", headers: { Origin: origin, Cookie: visitor } })).status, 404);
  assert.match(await linkListed(), /Accepted by @googletest123/);

  // Two concurrent eligible accounts race: exactly one joins, and the GitHub
  // winner proves the same provider-neutral link works for GitHub accounts.
  const raceLink = await call(rosterPath, {
    method: "POST", headers: { Origin: origin, Cookie: cookie }, body: new URLSearchParams({ action: "create_link" }),
  });
  const raceToken = /value="[^"]*\/invite\/([A-Za-z0-9_-]{43})"/.exec(await raceLink.text())?.[1];
  assert.ok(raceToken);
  const [raceFirst, raceSecond] = await Promise.all([
    call(`/invite/${raceToken}`, { method: "POST", headers: { Origin: origin, Cookie: visitor } }),
    call(`/invite/${raceToken}`, { method: "POST", headers: { Origin: origin, Cookie: secondInvitee } }),
  ]);
  assert.deepEqual([raceFirst.status, raceSecond.status].sort(), [303, 404]);
  const raceWinner = raceFirst.status === 303 ? visitor : secondInvitee;
  const raceLoser = raceFirst.status === 303 ? secondInvitee : visitor;
  assert.equal((await callWith("/rooms/planning_room", raceWinner)).status, 200);
  assert.equal((await callWith("/rooms/planning_room", raceLoser)).status, 404);
  assert.match(await linkListed(), /5 joined/);

  // Revoking from the Members page stops further redemption.
  const thirdLink = await call(rosterPath, {
    method: "POST", headers: { Origin: origin, Cookie: cookie }, body: new URLSearchParams({ action: "create_link" }),
  });
  const thirdToken = /value="[^"]*\/invite\/([A-Za-z0-9_-]{43})"/.exec(await thirdLink.text())?.[1];
  assert.ok(thirdToken);
  const thirdId = /name="invitation" value="([0-9a-f-]{36})"/.exec(await linkListed())?.[1];
  assert.ok(thirdId);
  const webRevoked = await call(rosterPath, {
    method: "POST", headers: { Origin: origin, Cookie: cookie },
    body: new URLSearchParams({ action: "revoke_link", invitation: thirdId }),
  });
  assert.equal(webRevoked.status, 303);
  assert.match(await linkListed(), /Revoked/);
  // A revoked link cannot be redeemed; the banned account still sees only the
  // neutral unavailable page, and the race winner (a member) is redirected.
  assert.equal((await call(`/invite/${thirdToken}`, { method: "POST", headers: { Origin: origin, Cookie: bannedVisitor } })).status, 404);
  assert.equal((await call(`/invite/${thirdToken}`, { method: "POST", headers: { Origin: origin, Cookie: visitor } })).status, 303);
  assert.equal((await call(inviteUrl, { method: "POST", headers: { Origin: origin } })).status, 401);

  // Targeted invitations use the same D1 lifecycle, with recipient proof
  // enforced even when an attacker holds the link. Concurrent duplicate
  // requests result in exactly one live invitation.
  const targetedRoster = "/rooms/web-created-private/members";
  const sendTarget = (action: string, fields: Record<string, string>) => call(targetedRoster, {
    method: "POST", headers: { Origin: origin, Cookie: cookie }, body: new URLSearchParams({ action, ...fields }),
  });
  assert.match(await (await callWith(targetedRoster, cookie)).text(), /No invitations sent yet/);
  assert.equal((await sendTarget("invite", { github: "sent-fixture" })).status, 303);
  const directRow = sentRow(await (await callWith(targetedRoster, cookie)).text(), "@sent-fixture");
  assert.match(directRow, /Last sent by @oauth-test[\s\S]*>Pending</);
  const directId = /data-invitation-id="([0-9a-f]{32})"/.exec(directRow)?.[1];
  assert.ok(directId);
  assert.equal((await sendTarget("resend_direct", { invitation: directId })).status, 303);
  assert.equal((await sendTarget("revoke_direct", { invitation: directId })).status, 303);
  assert.match(sentRow(await (await callWith(targetedRoster, cookie)).text(), "@sent-fixture"), />Revoked</);
  const [emailFirst, emailSecond] = await Promise.all([
    sendTarget("invite_email", { target: "google-oauth@example.test" }),
    sendTarget("invite_email", { target: "GOOGLE-OAUTH@example.test" }),
  ]);
  assert.deepEqual([emailFirst.status, emailSecond.status].sort(), [200, 409]);
  const emailResponse = emailFirst.status === 200 ? emailFirst : emailSecond;
  const emailPath = /value="[^\"]*(\/invite\/[A-Za-z0-9_-]{43})"/.exec(await emailResponse.text())?.[1];
  assert.ok(emailPath);
  const targetedView = await (await callWith(targetedRoster, cookie)).text();
  assert.match(targetedView, /google-oauth@example\.test/);
  assert.doesNotMatch(targetedView, new RegExp(emailPath));
  const wrongTarget = await callWith(emailPath, visitor);
  assert.equal(wrongTarget.status, 403);
  assert.match(await wrongTarget.text(), /different account/);
  assert.equal((await call(emailPath, { method: "POST", headers: { Origin: origin, Cookie: visitor } })).status, 403);
  assert.match(sentRow(await (await callWith(targetedRoster, cookie)).text(), "google-oauth@example.test"), /did not match the invitation[\s\S]*>Failed</);
  const targetedId = /name="invitation" value="([0-9a-f-]{36})"/.exec(targetedView)?.[1];
  assert.ok(targetedId);
  assert.equal((await sendTarget("invite_username", { target: "googletest123" })).status, 409);
  const resent = await sendTarget("resend_targeted", { invitation: targetedId });
  assert.equal(resent.status, 200);
  assert.match(sentRow(await (await callWith(targetedRoster, cookie)).text(), "google-oauth@example.test"), />Pending</);
  const resentPath = /value="[^\"]*(\/invite\/[A-Za-z0-9_-]{43})"/.exec(await resent.text())?.[1];
  assert.ok(resentPath && resentPath !== emailPath);
  assert.equal((await callWith(emailPath, googleCookie)).status, 404);
  assert.equal((await sendTarget("revoke_link", { invitation: targetedId })).status, 303);
  assert.equal((await callWith(resentPath, googleCookie)).status, 404);
  const targetedUsername = await sendTarget("invite_username", { target: "googletest123" });
  assert.equal(targetedUsername.status, 200);
  assert.match(await (await callWith("/rooms", googleCookie)).text(), /web-created-private\?accept-invitation=1/);
  const targetedJoin = await call("/rooms/web-created-private?accept-invitation=1", {
    method: "POST", headers: { Origin: origin, Cookie: googleCookie },
  });
  assert.equal(targetedJoin.status, 303);
  assert.equal(targetedJoin.headers.get("Location"), "/rooms/web-created-private?joined=1");
  assert.match(await (await callWith(targetedRoster, cookie)).text(), /Lounge username @googletest123[\s\S]*Accepted/);
  assert.equal((await sendTarget("invite_email", { target: "google-oauth@example.test" })).status, 409);

  // A flat queue must expose review work under both an open work parent and
  // an in-progress container, then permit each child to be reviewed independently.
  const reviewsPath = "/rooms/planning_room/reviews";
  const loadReviews = async (viewer = cookie) => {
    const res = await callWith(reviewsPath, viewer);
    assert.equal(res.status, 200);
    return res.text();
  };
  assert.equal((await callWith(reviewsPath, bannedVisitor)).status, 404);
  assert.match(await (await call(reviewsPath)).text(), /next=%2Frooms%2Fplanning_room%2Freviews/);
  const assertQueueCounts = (html: string, expectedContainers: number) => {
    const work = [...html.matchAll(/class="row" data-review-task=/g)].length;
    const containers = [...html.matchAll(/class="row review-container" data-review-task=/g)].length;
    assert.equal(containers, expectedContainers);
    assert.ok(work > 0);
    assert.match(html, new RegExp(`${work} work review${work === 1 ? "" : "s"} · ${containers} container ${containers === 1 ? "summary" : "summaries"}`));
  };
  const findBoardId = async (title: string) => {
    const board = await loadBoard(boardPath + "?q=" + encodeURIComponent(title));
    const id = new RegExp(`<a class="task-link" href="/rooms/planning_room/tasks/([^"?]+)\\?from=board[^>]*>${title}</a>`).exec(board)?.[1];
    assert.ok(id, title);
    return id;
  };
  const createReviewChild = async (parent: string, title: string) => {
    assert.equal((await boardPost({ action: "create_child", task: parent, title })).status, 303);
    return findBoardId(title);
  };
  assert.equal((await boardPost({ action: "create_task", title: "Open work parent" })).status, 303);
  const openParent = await findBoardId("Open work parent");
  const openChild = await createReviewChild(openParent, "Review under open parent");
  const firstChild = await createReviewChild(containerId, "Username claim fixture");
  const secondChild = await createReviewChild(containerId, "Username display fixture");
  const thirdChild = await createReviewChild(containerId, "Migration verification fixture");
  for (const id of [openChild, firstChild]) {
    assert.equal((await inviteePost({ action: "task_claim", task: id })).status, 303);
    assert.equal((await inviteePost({ action: "task_submit", task: id, description: "Test evidence" })).status, 303);
  }
  assert.equal((await boardPost({ action: "task_claim", task: secondChild })).status, 303);
  const queue = await loadReviews();
  assert.match(queue, /Oldest submitted first/);
  assert.match(queue, /aria-current="page">Reviews/);
  assertQueueCounts(queue, 0);
  assert.match(queue, /Under <a[^>]*>Open work parent<\/a>[\s\S]*?Review under open parent/);
  assert.match(queue, /Under <a[^>]*>Release checklist<\/a>[\s\S]*?Username claim fixture/);
  assert.match(queue, /Username claim fixture<\/a>[\s\S]*?Submitted by pending-invitee/);
  assert.ok(queue.indexOf(`data-review-task="${openChild}"`) < queue.indexOf(`data-review-task="${firstChild}"`));
  assert.doesNotMatch(queue, new RegExp(`data-review-task="${containerId}"`));
  const ownQueue = await loadReviews(invitee);
  assert.match(ownQueue, /You submitted this work\. Another participant must review it\./);
  const reviewTaskUrl = (id: string) => `/rooms/planning_room/tasks/${id}?from=review`;
  const readSubmission = async (id: string, reviewer = cookie) => {
    const html = await (await callWith(reviewTaskUrl(id), reviewer)).text();
    const submission = /name="submission" value="(\d+)"/.exec(html)?.[1];
    assert.ok(submission, `Review controls for ${id}`);
    assert.match(html, /Back to reviews/);
    return submission;
  };
  const reviewPost = (id: string, submission: string, action: "approve" | "changes", viewer = cookie) =>
    call(reviewTaskUrl(id), { method: "POST", headers: { Origin: origin, Cookie: viewer }, body: new URLSearchParams({ action, submission, message: "Review fixture decision" }) });
  const ownSubmission = await readSubmission(firstChild);
  assert.equal((await reviewPost(firstChild, ownSubmission, "approve", invitee)).status, 409);
  const approved = await reviewPost(firstChild, ownSubmission, "approve");
  assert.equal(approved.status, 303);
  assert.equal(approved.headers.get("Location"), reviewsPath);
  assert.doesNotMatch(await loadReviews(), new RegExp(`data-review-task="${firstChild}"`));
  assert.match(await (await callWith(reviewTaskUrl(secondChild), cookie)).text(), /<dt>Status<\/dt><dd><span class="tag">In progress/);
  assert.equal((await boardPost({ action: "task_submit", task: secondChild, description: "Owner evidence" })).status, 303);
  const rejected = await reviewPost(secondChild, await readSubmission(secondChild, invitee), "changes", invitee);
  assert.equal(rejected.status, 303);
  assert.doesNotMatch(await loadReviews(), new RegExp(`data-review-task="${secondChild}"`));
  assert.match(await (await callWith(reviewTaskUrl(secondChild), cookie)).text(), /<dt>Status<\/dt><dd><span class="tag">Open/);
  assert.match(await (await callWith(reviewTaskUrl(containerId), cookie)).text(), /<dt>Status<\/dt><dd><span class="tag">In progress/);
  assert.match(await (await callWith(reviewTaskUrl(firstChild), cookie)).text(), /<dt>Status<\/dt><dd><span class="tag complete">Complete/);
  assert.match(await (await callWith(reviewTaskUrl(thirdChild), cookie)).text(), /<dt>Status<\/dt><dd><span class="tag">Open/);
  for (const id of [secondChild, thirdChild]) {
    assert.equal((await inviteePost({ action: "task_claim", task: id })).status, 303);
    assert.equal((await inviteePost({ action: "task_submit", task: id, description: "Rechecked evidence" })).status, 303);
  }
  const pendingFinal = await loadReviews();
  assert.match(pendingFinal, new RegExp(`data-review-task="${containerId}"[\\s\\S]*?Final container review · 1/3 children complete[\\s\\S]*?Waiting for all child approvals`));
  assertQueueCounts(pendingFinal, 1);
  for (const id of [secondChild, thirdChild]) assert.equal((await reviewPost(id, await readSubmission(id), "approve")).status, 303);
  const finalQueue = await loadReviews();
  assertQueueCounts(finalQueue, 1);
  assert.match(finalQueue, new RegExp(`data-review-task="${containerId}"[\\s\\S]*?Final container review · 3/3 children complete[\\s\\S]*?Submitted by system`));
  const finalSubmission = await readSubmission(containerId);
  assert.equal((await reviewPost(containerId, finalSubmission, "approve")).status, 303);
  assert.doesNotMatch(await loadReviews(), new RegExp(`data-review-task="${containerId}"`));
  assert.match(await (await callWith(reviewTaskUrl(containerId), cookie)).text(), /<dt>Status<\/dt><dd><span class="tag complete">Complete/);
  assert.equal((await boardPost({ action: "task_status", task: firstChild, status: "open" })).status, 303);
  const reopenedBrowserParent = await (await callWith(reviewTaskUrl(containerId), cookie)).text();
  assert.match(reopenedBrowserParent, /<dt>Status<\/dt><dd><span class="tag">In progress/);
  assert.match(reopenedBrowserParent, /Container status changed automatically/);
  assert.match(reopenedBrowserParent, new RegExp(`task ${firstChild}: complete to open`));

  const mcp = await call("/mcp", {
    method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(mcp.status, 401);
  const foreign = await call("/auth/web/sign-out", { method: "POST", headers: { Cookie: cookie, Origin: "https://example.com" } });
  assert.equal(foreign.status, 403);
  // A supplied foreign or null Origin must never fall through to Referer.
  const foreignWithTrustedReferer = await call("/auth/web/sign-out", {
    method: "POST", headers: { Cookie: cookie, Origin: "https://example.com", Referer: origin + "/rooms" },
  });
  assert.equal(foreignWithTrustedReferer.status, 403);
  const nullOriginWithTrustedReferer = await call("/auth/web/sign-out", {
    method: "POST", headers: { Cookie: cookie, Origin: "null", Referer: origin + "/rooms" },
  });
  assert.equal(nullOriginWithTrustedReferer.status, 403);
  const noSourceProof = await call("/auth/web/sign-out", { method: "POST", headers: { Cookie: cookie } });
  assert.equal(noSourceProof.status, 403);
  // Some browser form submits omit Origin; a trusted same-origin Referer is
  // the bounded compatibility fallback.
  const signedOut = await call("/auth/web/sign-out", { method: "POST", headers: { Cookie: cookie, Referer: origin + "/rooms" } });
  assert.equal(signedOut.status, 303);
  assert.match(await (await callWith("/rooms", cookie)).text(), /href="\/auth\/web\/sign-in">Sign in<\/a>/);
  console.log("Web rooms passed: sign-in, invitations, membership roster, room creation and renaming, board projects and tasks, nested ticket tree, and sign-out.");
}

// Exercise the actual D1 trigger transaction through the browser callbacks.
export async function verifySameEmailMerge(origin: string) {
  const call = (path: string, cookie = "", fields?: Record<string, string>) => fetch(origin + path, {
    redirect: "manual", headers: { Cookie: cookie, Origin: origin },
    ...(fields ? { method: "POST", body: new URLSearchParams(fields) } : {}),
  });
  const signIn = async (provider: string, next = "/rooms") => {
    const start = await call(`/auth/web/${provider}?next=${encodeURIComponent(next)}`);
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    return call(`/auth/${provider}/callback?` + new URLSearchParams({ state, code: `merge-${provider}-code` }),
      sessionCookie(start, "__Host-lounge-web-login"));
  };
  const target = await signIn("google");
  const oldSession = sessionCookie(target, "__Host-lounge-session");
  assert.equal((await call("/account", oldSession, { username: "mergedname" })).status, 303);
  const request = await signIn("github");
  const token = /%2Fauth%2Flink%2F([A-Za-z0-9_-]{43})/.exec(await request.text())?.[1];
  assert.ok(token);
  const path = `/auth/link/${token}`;
  const proof = await signIn("google", path);
  const freshSession = sessionCookie(proof, "__Host-lounge-session");
  const preview = await (await call(path, freshSession)).text();
  assert.match(preview, /@legacyname will be released/);
  const revision = /name="merge_revision" value="([^"]+)"/.exec(preview)?.[1]?.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
  assert.ok(revision);
  assert.equal((await call(path, oldSession, { merge_revision: revision })).status, 409);
  assert.equal((await call(path, freshSession, { merge_revision: revision })).status, 303);
  assert.equal((await call(path, freshSession, { merge_revision: revision })).status, 404);
  for (const provider of ["github", "google"]) {
    const signed = await signIn(provider);
    const cookie = sessionCookie(signed, "__Host-lounge-session");
    const rooms = await (await call("/rooms", cookie)).text();
    assert.match(rooms, /@mergedname/);
    assert.match(rooms, /web-unrelated/);
    assert.match(rooms, /merge-pending\?accept-invitation=1/);
    assert.match(await (await call("/rooms/web-unrelated", cookie)).text(), /Preserved merge journal/);
    assert.match(await (await call("/rooms/web-unrelated/board", cookie)).text(), /Preserved claim/);
  }
  console.log("Same-email merge passed on D1 with both providers, preserved work and replay protection.");
}
