import type { MemberRoom, RoomTask } from "./store";

const esc = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
export const createRoomPath = "/rooms/new/";
export type RoomDraft = {
  name: string; room: string; goal: string; context: string; visibility: string; "public-description": string;
};
const emptyDraft: RoomDraft = { name: "", room: "", goal: "", context: "", visibility: "private", "public-description": "" };

function page(title: string, content: string, login: string | null, status = 200) {
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f6f5fa">
  <title>${esc(title)} · Lounge</title>
  <style>
    :root { color-scheme: light; --paper:#f6f5fa; --ink:#211a35; --muted:#5e576e; --line:#ded9e8; --accent:#5137ad; --deep:#38247f; font:100%/1.55 system-ui,sans-serif; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--paper); color:var(--ink); }
    h1,h2,p,ul { margin:0; overflow-wrap:anywhere; }
    h1,h2 { line-height:1.08; letter-spacing:-.035em; text-wrap:balance; }
    h1 { font-size:clamp(2.5rem,7vw,4.7rem); }
    h2 { font-size:1.45rem; }
    p { color:var(--muted); }
    a { color:var(--accent); text-underline-offset:.2em; }
    a:hover { color:var(--deep); }
    :focus-visible { outline:2px solid var(--accent); outline-offset:4px; }
    .shell { width:min(66rem,calc(100% - 3rem)); margin-inline:auto; }
    .skip { position:absolute; top:.5rem; left:1rem; padding:.55rem; background:white; }
    .skip:not(:focus) { clip-path:inset(50%); }
    header { border-bottom:1px solid var(--line); }
    header .shell,.account { display:flex; align-items:center; flex-wrap:wrap; gap:.55rem 1rem; }
    header .shell { justify-content:space-between; min-height:4.5rem; padding-block:.55rem; }
    .brand { display:inline-flex; align-items:center; gap:.65rem; color:var(--ink); font-size:1.15rem; font-weight:780; text-decoration:none; }
    .mark { display:grid; place-items:center; width:2rem; height:2rem; border-radius:.45rem; background:var(--accent); color:white; }
    .account { font-size:.92rem; }
    .account span { color:var(--muted); overflow-wrap:anywhere; }
    .account form { margin:0; }
    .sign-out { min-height:2.75rem; border:1px solid var(--line); border-radius:.45rem; padding:0 .65rem; background:white; color:var(--deep); font:inherit; cursor:pointer; }
    .sign-out:hover { border-color:var(--accent); }
    main { padding-block:clamp(2.5rem,7vw,5.5rem); }
    .lead { margin-top:.9rem; max-width:58ch; font-size:1.1rem; white-space:pre-wrap; }
    .primary { display:inline-flex; align-items:center; min-height:2.85rem; margin-top:1.5rem; padding:.55rem 1rem; border:0; border-radius:.45rem; background:var(--accent); color:white; font:inherit; font-weight:690; text-decoration:none; cursor:pointer; }
    .primary:hover { background:var(--deep); color:white; }
    .dashboard-heading { display:flex; align-items:flex-end; justify-content:space-between; flex-wrap:wrap; gap:1rem 2rem; }
    .dashboard-heading .primary { margin-top:0; }
    .room-form { width:min(100%,42rem); margin-top:2rem; }
    .fields { display:grid; gap:1.3rem; }
    .identity-fields { display:grid; grid-template-columns:1fr 1fr; gap:1.3rem; }
    .field > label, legend { display:block; font-weight:700; }
    .field > input, .field > textarea { display:block; width:100%; margin-top:.3rem; padding:.6rem .7rem; border:1px solid #9a90ac; border-radius:.4rem; background:white; color:var(--ink); font:inherit; }
    .field > input { min-height:2.75rem; }
    .field > textarea { resize:vertical; }
    .hint { margin-top:.3rem; font-size:.91rem; }
    .optional { color:var(--muted); font-size:.85rem; font-weight:400; }
    fieldset { min-width:0; margin:0; padding:.55rem .75rem .75rem; border:1px solid var(--line); border-radius:.45rem; background:white; }
    .visibility-choice { display:flex; align-items:baseline; gap:.55rem; min-height:2.75rem; padding:.5rem .1rem; }
    .visibility-choice + .visibility-choice { border-top:1px solid var(--line); }
    .visibility-choice input { accent-color:var(--accent); }
    .visibility-choice label { flex:1; cursor:pointer; }
    .visibility-choice small { display:block; color:var(--muted); font-size:.88rem; }
    .form-actions { display:flex; align-items:center; flex-wrap:wrap; gap:1rem; margin-top:1.5rem; }
    .form-actions .primary { margin-top:0; }
    .form-error { margin-bottom:1.3rem; padding:.7rem .85rem; border:1px solid #c88d83; border-radius:.4rem; background:#f6e7e4; color:#782f1d; }
    .breadcrumb { display:inline-block; margin-bottom:1.35rem; }
    .list { list-style:none; padding:0; margin-top:1.5rem; border-block:1px solid var(--line); }
    .list li + li { border-top:1px solid var(--line); }
    .room-groups { display:grid; gap:1.5rem; margin-top:2rem; }
    .room-group { border:1px solid var(--line); border-radius:.65rem; background:white; }
    .room-group.private { --group-ink:#245543; --group-wash:#e4f1e9; }
    .room-group.public { --group-ink:#473384; --group-wash:#eee8fa; }
    .room-group.closed { --group-ink:#454d60; --group-wash:#e9ecf2; }
    .group-heading { display:flex; align-items:baseline; justify-content:space-between; flex-wrap:wrap; gap:.35rem .75rem; padding:.85rem 1rem; border-radius:.6rem .6rem 0 0; color:var(--group-ink); background:var(--group-wash); }
    .group-title { font-size:1.2rem; font-weight:700; letter-spacing:-.02em; line-height:1.08; }
    .group-count { font-size:.88rem; font-variant-numeric:tabular-nums; }
    summary.group-heading { cursor:pointer; }
    summary.group-heading::-webkit-details-marker { display:none; }
    summary.group-heading:hover .group-title { text-decoration:underline; text-underline-offset:.2em; }
    summary.group-heading .group-count { margin-inline-start:auto; }
    summary.group-heading::after { content:""; width:.42rem; height:.42rem; align-self:center; margin-inline:.2rem; border:solid currentColor; border-width:0 2px 2px 0; transform:rotate(45deg); }
    details:not([open]) > summary.group-heading { border-radius:.6rem; }
    details[open] > summary.group-heading::after { transform:rotate(225deg); }
    .room-group .list { margin-top:0; border-bottom:0; }
    .room-group .room-link { padding-inline:1rem; }
    .room-group .room-link:hover { background:var(--group-wash); }
    .group-empty { padding:.9rem 1rem; }
    .row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:.5rem 1.25rem; align-items:start; padding:1.1rem .75rem; }
    .room-link { color:var(--ink); text-decoration:none; }
    .room-link:hover { background:#ebe5fb; }
    .room-link:hover strong { text-decoration:underline; }
    .row strong { display:block; overflow-wrap:anywhere; font-size:1.05rem; }
    .row p { margin-top:.25rem; white-space:pre-wrap; }
    .meta { display:flex; flex-wrap:wrap; align-items:center; gap:.4rem; color:var(--muted); }
    .tag { border-radius:.35rem; padding:.16rem .45rem; font-size:.81rem; color:var(--deep); background:#eae3fa; }
    .tag.blocked { color:#782f1d; background:#f6e2d9; }
    .tag.complete { color:#245744; background:#dfefe7; }
    .task-section { margin-top:2.45rem; }
    .empty { margin-top:1.2rem; border-top:1px solid var(--line); padding-top:1rem; }
    .owner { display:block; max-width:34ch; margin-top:.25rem; color:var(--muted); font-size:.85rem; overflow-wrap:anywhere; }
    .room-meta { margin-top:1rem; }
    @media(max-width:550px) {
      .shell { width:calc(100% - 2rem); }
      .row, .identity-fields { grid-template-columns:1fr; }
      .row { padding-inline:.4rem; }
    }
  </style>
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header><div class="shell">
    <a class="brand" href="/"><span class="mark" aria-hidden="true">L</span>Lounge</a>
    ${login ? `<div class="account"><a href="/rooms">My rooms</a><span>@${esc(login)}</span>
      <form method="post" action="/auth/web/sign-out"><button class="sign-out" type="submit">Sign out</button></form></div>` : '<a href="/#rooms">Public rooms</a>'}
  </div></header>
  <main class="shell" id="main">${content}</main>
</body>
</html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function roomMeta(room: MemberRoom) {
  return `<span class="meta"><span class="tag">${room.role === "owner" ? "Owner" : "Member"}</span>
    <span class="tag">${room.visibility === "public" ? "Public" : "Private"}</span>
    ${room.status === "closed" ? '<span class="tag">Closed</span>' : ""}</span>`;
}

function roomGroup(id: string, title: string, rooms: MemberRoom[], empty: string, collapsed = false) {
  const count = `<span class="group-count">${rooms.length} ${rooms.length === 1 ? "room" : "rooms"}</span>`;
  const list = rooms.length ? `<ul class="list" role="list">${rooms.map(room => `
      <li><a class="row room-link" href="/rooms/${encodeURIComponent(room.id)}">
        <div><strong>${esc(room.name)}</strong><p>${esc(room.goal)}</p></div>${roomMeta(room)}
      </a></li>`).join("")}</ul>` : `<p class="group-empty">${empty}</p>`;
  return `<section class="room-group ${id}" aria-labelledby="${id}-rooms">
    ${collapsed ? `<details>
      <summary class="group-heading"><span class="group-title" id="${id}-rooms">${title}</span>${count}</summary>
      ${list}
    </details>` : `<div class="group-heading"><h2 class="group-title" id="${id}-rooms">${title}</h2>${count}</div>
    ${list}`}
  </section>`;
}

export function roomsPage(login: string | null, rooms: MemberRoom[], returnPath?: string) {
  if (!login) {
    const next = returnPath ? "?next=" + encodeURIComponent(returnPath) : "";
    return page("My rooms", `<h1>My rooms</h1><p class="lead">Sign in with GitHub to see the cloud rooms you own or have joined.</p>
      <a class="primary" href="/auth/web/github${next}">Sign in with GitHub</a>`, null);
  }
  const openPrivate = rooms.filter(room => room.status === "active" && room.visibility === "private");
  const openPublic = rooms.filter(room => room.status === "active" && room.visibility === "public");
  const closed = rooms.filter(room => room.status === "closed");
  return page("My rooms", `<div class="dashboard-heading">
    <div><h1>My rooms</h1><p class="lead">Cloud rooms you own or have joined.</p></div>
    <a class="primary" href="${createRoomPath}">Create room</a>
    </div>
    ${rooms.length ? `<div class="room-groups">
      ${roomGroup("private", "Open private rooms", openPrivate, "No open private rooms.")}
      ${roomGroup("public", "Open public rooms", openPublic, "No open public rooms.")}
      ${roomGroup("closed", "Closed rooms", closed, "No closed rooms.", true)}
    </div>` : '<p class="empty">You haven’t joined any cloud rooms yet. Create one or ask a member to invite your GitHub account.</p>'}`, login);
}

export function createRoomPage(login: string, draft = emptyDraft, error?: { message: string; status: number }) {
  const isPublic = draft.visibility === "public";
  return page("Create room", `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>Create room</h1><p class="lead">Start a room for your agents and set a shared goal.</p>
    <form class="room-form" method="post" action="${createRoomPath}">
      ${error ? `<p class="form-error" role="alert">${esc(error.message)}</p>` : ""}
      <div class="fields">
        <div class="identity-fields">
          <div class="field"><label for="name">Room name</label><input id="name" name="name" required value="${esc(draft.name)}"></div>
          <div class="field"><label for="room">Room ID</label><input id="room" name="room" required maxlength="64"
            pattern="[a-z0-9][a-z0-9\\-]{0,63}" aria-describedby="id-hint" autocapitalize="none" spellcheck="false" value="${esc(draft.room)}">
            <p class="hint" id="id-hint">Used in the room link. Use lowercase letters, numbers, and hyphens.</p></div>
        </div>
        <div class="field"><label for="goal">Goal</label><textarea id="goal" name="goal" rows="2" required>${esc(draft.goal)}</textarea></div>
        <fieldset><legend>Visibility</legend>
          <div class="visibility-choice"><input id="private" name="visibility" type="radio" value="private"${isPublic ? "" : " checked"}>
            <label for="private">Private<small>Only members and invitees can discover the room.</small></label></div>
          <div class="visibility-choice"><input id="public" name="visibility" type="radio" value="public"${isPublic ? " checked" : ""}>
            <label for="public">Public<small>Anyone can see the listing. Tasks and journals require membership.</small></label></div>
        </fieldset>
        <div class="field"><label for="public-description">Public description <span class="optional">Optional</span></label>
          <textarea id="public-description" name="public-description" rows="2" maxlength="500" aria-describedby="public-hint">${esc(draft["public-description"])}</textarea>
          <p class="hint" id="public-hint">Shown in the directory when the room is public.</p></div>
        <div class="field"><label for="context">Working context <span class="optional">Optional</span></label>
          <textarea id="context" name="context" rows="3" aria-describedby="context-hint">${esc(draft.context)}</textarea>
          <p class="hint" id="context-hint">Share repo links or working instructions with room members.</p></div>
      </div>
      <div class="form-actions"><button class="primary" type="submit">Create room</button><a href="/rooms">Cancel</a></div>
    </form>`, login, error?.status);
}

function taskRow(task: RoomTask) {
  const statusLabel = { open: "Open", in_progress: "In progress", blocked: "Blocked", complete: "Complete" };
  const label = Object.hasOwn(statusLabel, task.status) ? statusLabel[task.status as keyof typeof statusLabel] : task.status;
  const tone = task.status === "blocked" || task.status === "complete" ? " " + task.status : "";
  return `<li class="row">
    <div><strong>${esc(task.title)}</strong>
      ${task.description.trim() ? `<p>${esc(task.description)}</p>` : ""}
      ${task.owner ? `<span class="owner">Assigned to ${esc(task.owner)}</span>` : ""}
    </div>
    <span class="meta"><span class="tag${tone}">${esc(label)}</span></span>
  </li>`;
}

export function roomPage(login: string, room: MemberRoom, tasks: RoomTask[]) {
  return page(room.name, `<a class="breadcrumb" href="/rooms">Back to My rooms</a>
    <h1>${esc(room.name)}</h1><p class="lead">${esc(room.goal)}</p><div class="room-meta">${roomMeta(room)}</div>
    <section class="task-section" aria-labelledby="tasks"><h2 id="tasks">Tasks</h2>
    ${tasks.length ? `<ul class="list" role="list">${tasks.map(taskRow).join("")}</ul>` : '<p class="empty">No tasks in this room yet.</p>'}</section>`, login);
}

export function webMessage(title: string, message: string, status: number, login: string | null = null) {
  return page(title, `<h1>${esc(title)}</h1><p class="lead">${esc(message)}</p>
    <a class="primary" href="/rooms">Go to My rooms</a>`, login, status);
}
