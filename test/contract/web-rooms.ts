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
  const docsPageResponse = await call("/docs");
  assert.equal(docsPageResponse.status, 200);
  const docsHtml = await docsPageResponse.text();
  assert.match(docsHtml, /<h1>Lounge guide<\/h1>/);
  assert.match(docsHtml, /How everything relates/);
  assert.match(docsHtml, /<table>/);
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
  const invitationGroup = /<section class="room-group invitations"[^>]*>([\s\S]*?)<\/section>/.exec(rooms)?.[1];
  assert.ok(invitationGroup);
  assert.match(invitationGroup, /Invitations[\s\S]*1 pending[\s\S]*href="\/rooms\/web-invited"[\s\S]*Invited room/);
  assert.doesNotMatch(groups.map(group => group[2]).join(""), /Invited room/);
  assert.doesNotMatch(rooms, /Private goal|Unrelated room|Lounge demo/);
  assert.match(rooms, /href="\/rooms\/new\/">Create room/);

  const createRoom = await (await callWith("/rooms/new/", cookie)).text();
  assert.match(createRoom, /aria-describedby="goal-hint"/);
  assert.match(createRoom, /how participants should coordinate and check their work/);

  const room = await callWith("/rooms/web-owned", cookie);
  const roomHtml = await room.text();
  assert.equal(room.status, 200);
  assert.doesNotMatch(roomHtml, /<h2 id="projects">/);
  const taskSection = /<section class="task-section"[^>]*>([\s\S]*?)<\/section>/.exec(roomHtml)?.[1];
  assert.ok(taskSection);
  assert.match(taskSection, /<h2 id="tasks">In development<\/h2>/);
  assert.ok(taskSection.includes('href="/rooms/web-owned/tasks/web-task" title="Confirm &#60;release&#62;">Confirm &#60;release&#62;</a>'));
  assert.doesNotMatch(taskSection, /Verify the release build|In progress|Assigned to|class="tag"/);
  assert.match(roomHtml, /Open, review, blocked, and completed tasks are on the <a href="\/rooms\/web-owned\/board">board<\/a>/);
  assert.match(roomHtml, /href="\/rooms\/web-owned\/board">Board/);
  assert.match(await (await call("/rooms/web-owned/tasks/web-task")).text(), /Sign in with GitHub/);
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
  assert.doesNotMatch(roomActivity, /<details class="activity-more">/);
  assert.equal([...roomActivity.matchAll(/<li>/g)].length, 4);
  assert.match(roomActivity, /<details class="note-card"><summary><span class="event-note note-preview">Pilot rollout decision/);
  assert.match(roomActivity, /<span class="note-toggle"><\/span><\/summary>\s*<p class="event-note">Pilot rollout decision/);
  assert.match(roomActivity, /Expand a card to read the full note exactly as it was posted[\s\S]*?<\/details>/);
  assert.equal([...roomActivity.matchAll(/<details class="note-card">/g)].length, 1);
  assert.match(await (await callWith("/rooms/web-member", cookie)).text(), /No tasks in development right now/);
  const rosterPath = "/rooms/web-owned/members";
  assert.match(await (await call(rosterPath)).text(), /next=%2Frooms%2Fweb-owned%2Fmembers/);
  assert.match(roomHtml, /href="\/rooms\/web-owned\/members">Members/);
  const roster = await callWith(rosterPath, cookie);
  assert.equal(roster.status, 200);
  const rosterHtml = await roster.text();
  assert.match(rosterHtml, /Joined members[\s\S]*2 joined[\s\S]*@oauth-test[\s\S]*Owner[\s\S]*@teammate[\s\S]*Join date unavailable/);
  assert.match(rosterHtml, /Open invitations[\s\S]*1 pending[\s\S]*@pending-invitee[\s\S]*>Pending</);
  assert.doesNotMatch(rosterHtml, /Verification agent|joined-room-invitee/);
  const modRoster = await callWith("/rooms/web-member/members", cookie);
  assert.equal(modRoster.status, 200);
  assert.match(await modRoster.text(), /Moderator[\s\S]*@joined-room-invitee/);
  const invitee = "__Host-lounge-session=" + "c".repeat(64);
  assert.equal((await callWith(rosterPath, invitee)).status, 404);
  assert.equal((await call("/rooms/web-owned", {
    method: "POST", headers: { Origin: origin, Cookie: invitee }, body: new URLSearchParams({ action: "join" }),
  })).status, 303);
  const joinedRoster = await (await callWith(rosterPath, cookie)).text();
  assert.match(joinedRoster, /3 joined[\s\S]*@pending-invitee[\s\S]*Joined <time datetime="\d{4}-\d{2}-\d{2}T/);
  assert.match(joinedRoster, /0 pending[\s\S]*No pending invitations/);
  assert.equal((await callWith(rosterPath, invitee)).status, 404);
  assert.doesNotMatch(await (await callWith("/rooms/web-owned", invitee)).text(), /href="\/rooms\/web-owned\/members"/);
  assert.equal((await call(rosterPath, { method: "POST", headers: { Origin: origin, Cookie: cookie } })).status, 405);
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
  assert.match(await (await callWith("/rooms/web-created-private/members", cookie)).text(),
    /@oauth-test[\s\S]*Joined <time datetime="\d{4}-\d{2}-\d{2}T[\s\S]*Owner/);
  assert.match(createdHtml, /Web-created private room[\s\S]*Owner[\s\S]*Private[\s\S]*No tasks/);
  assert.match(createdHtml, /Room created[\s\S]*@oauth-test[\s\S]*source-web/);
  assert.equal((await post(draft, cookie)).status, 409);
  const publicRoom = await post({ ...draft, room: "web-created-public", name: "Web-created public room", visibility: "public", "public-description": "Public summary", "self-join": "on" }, cookie);
  assert.equal(publicRoom.status, 303);
  assert.equal(publicRoom.headers.get("Location"), "/rooms/web-created-public");
  const visitor = "__Host-lounge-session=" + "b".repeat(64);
  assert.match(await (await callWith("/rooms/web-created-public", visitor)).text(), /Join Web-created public room/);
  const kbPath = "/rooms/web-created-public/knowledge";
  const knowledgePost = (details: Record<string, string>, credential = cookie) => call(kbPath, {
    method: "POST", headers: { Origin: origin, Cookie: credential }, body: new URLSearchParams(details),
  });
  const entry = { title: "Release checklist", keywords: "architecture, rollback", body: "A private checklist <script>alert(1)</script>" };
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
  assert.match(await (await callWith("/rooms/web-created-public", visitor)).text(), /@web-visitor[\s\S]*No tasks/);
  assert.match(await (await callWith("/rooms/web-created-public/members", cookie)).text(),
    /@web-visitor[\s\S]*Joined <time datetime="\d{4}-\d{2}-\d{2}T/);
  assert.equal((await callWith("/rooms/web-created-public/members", visitor)).status, 404);
  const browse = await (await callWith(kbPath, visitor)).text();
  assert.match(browse, /Browse by keyword[\s\S]*q=architecture[\s\S]*Recent entries[\s\S]*Release checklist/);
  const results = await (await callWith(kbPath + "?q=ROLLBACK", visitor)).text();
  assert.match(results, /Search results[\s\S]*Release checklist/);
  assert.match(await (await callWith(kbPath + "?q=unrelated", visitor)).text(), /No entries match/);
  const document = await (await callWith(entryPath, visitor)).text();
  assert.match(document, /A private checklist &#60;script&#62;/);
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
  assert.ok(directory.some((room: { id: string; description: string }) => room.id === "web-created-public" && room.description === "Public summary"));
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
  const accept = (credential: string, source = origin) => call(invitation, {
    method: "POST", headers: { Origin: source, Cookie: credential }, body: new URLSearchParams({ action: "join" }),
  });
  assert.equal((await callWith(invitation + "/board", cookie)).status, 404);
  assert.equal((await callWith(invitation + "/knowledge", cookie)).status, 404);
  assert.equal((await callWith(invitation, visitor)).status, 404);
  assert.equal((await accept(visitor)).status, 404);
  const invitationHtml = await (await callWith(invitation, cookie)).text();
  assert.match(invitationHtml, /Accept invitation/);
  assert.doesNotMatch(invitationHtml, /Private goal/);
  assert.equal((await accept(cookie, "https://example.com")).status, 403);
  const accepted = await accept(cookie);
  assert.equal(accepted.status, 303);
  assert.equal(accepted.headers.get("Location"), invitation);
  const joinedRoom = await (await callWith(invitation, cookie)).text();
  assert.match(joinedRoom, /Private goal/);
  assert.match(joinedRoom, /Joined the room[\s\S]*source-web/);
  const updatedDashboard = await (await callWith("/rooms", cookie)).text();
  assert.match(updatedDashboard, /No pending invitations for this GitHub account/);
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
  const releaseBoard = await loadBoard(release.location);
  assert.match(releaseBoard, /Prepare release/);
  assert.doesNotMatch(releaseBoard, /Write docs|Confirm &\#60;release&\#62;/);
  assert.equal((await boardPost({ action: "move_task", task: "web-task", project: release.id })).status, 303);
  const movedBoard = await loadBoard(release.location);
  assert.match(movedBoard, /id="column-in_progress"[\s\S]*Confirm &\#60;release&\#62;/);
  assert.match(movedBoard, /href="\/rooms\/web-owned\/tasks\/web-task\?from=board&#38;project=/);
  const story = await boardPost({ action: "create_task", title: "Story with markdown", project: release.id,
    description: "## Goal\n\n- Ship the **detail** view\n- See [the docs](https://example.com/guide) or `bun test`\n\n<script>alert(1)</script>" });
  assert.equal(story.status, 303);
  const storyBoard = await loadBoard(release.location);
  const storyHref = /href="(\/rooms\/web-owned\/tasks\/[^"?]+)\?from=board[^>]*>Story with markdown<\/a>/.exec(storyBoard)?.[1];
  assert.ok(storyHref);
  const storyHtml = await (await callWith(storyHref + "?from=board", cookie)).text();
  assert.match(storyHtml, /<h1 id="task-title">Story with markdown<\/h1>/);
  assert.match(storyHtml, /<div class="task-md"><h3>Goal<\/h3><ul><li>Ship the <strong>detail<\/strong> view<\/li>/);
  assert.match(storyHtml, /<a href="https:\/\/example.com\/guide" target="_blank" rel="noopener noreferrer">the docs<\/a> or <code>bun test<\/code><\/li><\/ul>/);
  assert.match(storyHtml, /&#60;script&#62;alert\(1\)&#60;\/script&#62;/);
  assert.doesNotMatch(storyHtml, /<script>/);
  const note = await call(storyHref, { method: "POST", headers: { Origin: origin, Cookie: cookie }, body: new URLSearchParams({ action: "note", message: "Browser handoff note" }) });
  assert.equal(note.status, 303);
  assert.match(await (await callWith(storyHref, cookie)).text(), /Browser handoff note/);
  assert.match(await (await callWith("/rooms/web-owned", cookie)).text(), /Browser handoff note/);

  const prepareId = /Prepare release<\/a>[\s\S]*?name="task" value="([^"]+)"/.exec(allBoard)?.[1];
  assert.ok(prepareId);
  assert.equal((await boardPost({ action: "task_claim", task: prepareId })).status, 303);
  const claimedBoard = await loadBoard(release.location);
  assert.match(claimedBoard, /id="column-in_progress"[\s\S]*Prepare release/);
  assert.match(claimedBoard, /chip owner/);
  assert.match(claimedBoard, /Block…[\s\S]*Submit for review…/);
  const blockedAttempt = await boardPost({ action: "task_block", task: prepareId });
  assert.equal(blockedAttempt.status, 400);
  assert.match(await blockedAttempt.text(), /Describe what is blocking/);
  assert.equal((await boardPost({ action: "task_block", task: prepareId, description: "Waiting on credentials" })).status, 303);
  const blockedBoard = await loadBoard(release.location);
  assert.match(blockedBoard, /id="column-blocked"[\s\S]*Prepare release/);
  assert.match(blockedBoard, /Unblock/);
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

  // Nested ticket tree: children collapse by default, expand on request,
  // the rollup stays visible while collapsed, filters match the whole
  // subtree, and a child can be created and moved from the board and the
  // task page. "Prepare release" is in review here, so adding a child
  // returns it to in progress, as the nested-tickets design requires.
  const childPost = await boardPost({ action: "create_child", task: prepareId, title: "Verify the release build",
    description: "Run the release checks" });
  assert.equal(childPost.status, 303);
  const childLocation = childPost.headers.get("Location");
  assert.ok(childLocation?.includes("expand=" + prepareId));
  const collapsedBoard = await loadBoard(boardPath);
  assert.doesNotMatch(collapsedBoard, /<a class="task-link"[^>]*>Verify the release build<\/a>/);
  assert.match(collapsedBoard, /Prepare release[\s\S]*?1 child: 0 complete, 0 in progress, 1 open, 0 in review, 0 blocked/);
  assert.match(collapsedBoard, /Expand \(1 child\)/);
  const expandedBoard = await loadBoard(boardPath + "?expand=" + prepareId);
  assert.match(expandedBoard, /<a class="task-link"[^>]*>Verify the release build<\/a>/);
  assert.match(expandedBoard, /Collapse \(1 child\)/);
  assert.match(expandedBoard, /↳ under Prepare release/);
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
  assert.doesNotMatch(movedToRoot, /Expand \(1 child\)/);
  assert.doesNotMatch(movedToRoot, /↳ under Prepare release/);
  assert.equal((await boardPost({ action: "move_parent", task: childId, parent: prepareId })).status, 303);
  const containerChild = await boardPost({ action: "create_child", task: prepareId, title: "Release checklist",
    is_container: "1" });
  assert.equal(containerChild.status, 303);
  const expandedAgain = await loadBoard(boardPath + "?expand=" + prepareId);
  assert.match(expandedAgain, /Release checklist/);
  assert.match(expandedAgain, /<span class="chip">Container<\/span>/);
  assert.match(expandedAgain, /2 children: 0 complete, 0 in progress, 2 open, 0 in review, 0 blocked/);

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
      goal: "Deliver the release safely", context: "Verify in staging first" }),
  });
  assert.equal(contextUpdate.status, 303);
  const knowledgeContext = await (await callWith(kbPath, visitor)).text();
  assert.match(knowledgeContext, /Deliver the release safely[\s\S]*Shared room context[\s\S]*Verify in staging first/);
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
  assert.match(projectOverview, /Moved to Release planning/);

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
  console.log("Web rooms passed: sign-in, invitations, membership roster, room creation and renaming, board projects and tasks, nested ticket tree, and sign-out.");
}
