import { LoungeError, validate } from "../../packages/protocol";
import { accountActor, accountProvider, hash } from "./auth";
import { attachPendingIdentity, emailFingerprint, findPendingLinkRequest, linkedIdentities, providerIdentity, providerLabel,
  resolveHostedIdentity } from "./accounts";
import { bindMergeProof, confirmSameEmailMerge, canonicalMergedAccount, readMergePreview } from "./account-merge";
import { accountUsername, claimUsername } from "./usernames";
import { resolveInviteTarget, targetedInviteLabels } from "./targeted-invites";
import { readAccountEmail, sealAccountEmail } from "./account-email-cookie";
import { browserAuthorizeUrl, browserCallbackPath, browserIdentity, browserProviderForCallbackPath, browserProviders,
  type BrowserProvider } from "./browser-identity";
import { homepage } from "./homepage";
import type { OAuthEnv } from "./mcp-oauth";
import { createInvitationDiagnostics, writeInvitationLog, type InvitationLogWriter } from "./observability";
import { acceptPendingRoomInvitation, archiveBoardTask, createBoardTask, createRoomProject, claimBoardTask, execute, findRoomHandle, joinableRoom, memberRooms, memberRoomArchive, memberRoomBoard, memberRoomDetail, memberRoomKnowledge, memberRoomReviews, memberRoomTask, moveBoardTask, noteRoomTask, ownerRoomSettings, pendingRoomInvitations, previewRoomInviteLink, publicRooms, redeemRoomInviteLink, restoreBoardTask, reviewRoomTask, roomInviteLinks, roomMembershipRoster, sentDirectInvites, setBoardTaskStatus, statusBoardTask, unblockBoardTask, type BoardStatus, type D1 } from "./store";
import { accountPage, createRoomPage, createRoomPath, docsPage, inviteAcceptPage, inviteLinkCreatedPage, inviteSignInPage, linkConfirmPage, mergeConfirmPage,
  linkStartPage, policyPage, roomArchivePage, roomArchiveUrl, roomJoinPage, roomMembersPage, roomBoardPage, roomBoardUrl, roomKnowledgePage,
  roomKnowledgeUrl, roomPage, roomReviewsPage, roomReviewsUrl, roomSettingsPage, roomTaskPage, roomsPage, signInChoicePage, webMessage,
  type RoomDraft, type TaskBoardContext } from "./web-pages";

// Loaded lazily so unit tests that import the web graph never parse markdown;
// the wrangler Text rule bundles docs/README.md into the Worker as text.
const docsGuide = () => import("./docs-source").then(module => module.docsGuide);

const sessionCookie = "__Host-lounge-session";
const accountEmailCookie = "__Host-lounge-account-email";
const loginCookie = "__Host-lounge-web-login";
const statePrefix = "lounge-web-";
const loginLifetime = 600;
const sessionLifetime = 7 * 86400;
const roomPath = /^\/rooms\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?:\/(?:(board|reviews|knowledge|members|settings|archive)|tasks\/([A-Za-z0-9_.!~*'()%-]+)))?$/;
// Invitation links are bearer credentials: 32 random bytes as 43 base64url
// characters. The strict shape keeps them out of the OAuth return-path
// allowlist and stops malformed tokens from reaching the hash lookup.
const inviteLinkPath = /^\/invite\/([A-Za-z0-9_-]{43})$/;
// Linking confirmations use the same 43-character token shape. The token is
// not a credential on its own: attaching also needs an active session for
// the target account (and only same-origin POSTs pass the global gate).
const linkPath = /^\/auth\/link\/([A-Za-z0-9_-]{43})$/;
// MCP linking carries the original /authorize restart inside the link URL:
// /auth/link/<token>?return=/authorize?... A direct invitation path may
// also survive linking. The return is validated here, again when the
// link page is served, and again before the confirmation POST redirects, so
// external or malformed values never become redirect targets.
const linkRestartPath = /^\/auth\/link\/[A-Za-z0-9_-]{43}\?return=/;
const authorizeRestart = (value: string | null | undefined) => {
  if (!value) return null;
  // One nesting level: the restart may ride inside a link URL, and the
  // embedded value must itself be a direct /authorize restart.
  const restart = /^\/authorize\?/.test(value) ? value
    : linkRestartPath.test(value)
      ? new URLSearchParams(value.slice(value.indexOf("?") + 1)).get("return") ?? ""
      : "";
  return /^\/authorize\?/.test(restart) ? restart : null;
};
const linkReturn = (value: string | null | undefined) => {
  if (!value) return null;
  const candidate = linkRestartPath.test(value) ? new URLSearchParams(value.slice(value.indexOf("?") + 1)).get("return") : value;
  return candidate && inviteLinkPath.test(candidate) ? candidate : authorizeRestart(value);
};
const returnPathAllowed = (next: string) => roomPath.test(next) || next === createRoomPath || inviteLinkPath.test(next) ||
  linkReturn(next) !== null || next === "/account" || linkPath.test(next);
const boardStatuses: readonly BoardStatus[] = ["open", "in_progress", "review", "blocked", "complete"];
const boardStatus = (value: string) => boardStatuses.find(lane => lane === value) ?? null;
const random = () => (crypto.randomUUID() + crypto.randomUUID()).replaceAll("-", "");
const now = () => Math.floor(Date.now() / 1000);

function cookieValue(request: Request, name: string) {
  const prefix = name + "=";
  return request.headers.get("Cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length) ?? null;
}

function cookie(request: Request, name: string) {
  const value = cookieValue(request, name);
  return value && /^[a-f0-9]{64}$/.test(value) ? value : null;
}

function setCookie(name: string, value: string, age: number) {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;
}

// Some browser form submissions omit Origin. Accept their same-origin Referer
// only when Origin is absent; a supplied malformed, null, or foreign Origin
// must never fall through to Referer.
function sameOriginPost(request: Request, url: URL) {
  const origin = request.headers.get("Origin");
  if (origin !== null) {
    try {
      const candidate = new URL(origin);
      return candidate.origin === url.origin && candidate.pathname === "/" &&
        !candidate.search && !candidate.hash && !candidate.username && !candidate.password;
    } catch {
      return false;
    }
  }
  const referer = request.headers.get("Referer");
  if (!referer) return false;
  try {
    return new URL(referer).origin === url.origin;
  } catch {
    return false;
  }
}

function redirect(location: string, cookies: string[] = []) {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 303, headers });
}

function formText(form: FormData, name: string) {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

async function createRoom(request: Request, db: D1, githubId: string, login: string, providerLogin: string) {
  const form = await request.formData().catch(() => null);
  if (!form) return createRoomPage(login, undefined, { message: "Enter the room details and try again.", status: 400 });
  const field = (name: keyof RoomDraft) => formText(form, name);
  const draft: RoomDraft = {
    name: field("name"), room: field("room"), goal: field("goal"),
    "product-requirement": field("product-requirement"), "expected-output": field("expected-output"),
    background: field("background"), "out-of-scope": field("out-of-scope"), "done-looks-like": field("done-looks-like"),
    context: field("context"),
    visibility: field("visibility") || "private", "public-description": field("public-description"),
    "self-join": form.get("self-join") === "on",
  };
  if (!draft.name || !draft.room || !draft.goal || !draft["product-requirement"] || !draft["expected-output"] ||
      !draft.background || !draft["out-of-scope"] || !draft["done-looks-like"]) {
    return createRoomPage(login, draft, { message: "Enter a room name, room ID, goal, product requirement, expected output, background, out of scope, and done looks like. Background, out of scope, and done looks like may be none.", status: 400 });
  }
  try {
    await execute(db, "room_create", draft, { accountId: githubId, login, actor: accountActor(githubId, "web") }, undefined, "web");
  } catch (error) {
    if (!(error instanceof LoungeError)) throw error;
    if (error.code === "conflict") {
      return createRoomPage(login, draft, { message: "That room ID is unavailable. Choose a different ID.", status: 409 });
    }
    if (error.code === "invalid_request") {
      const message = error.message === "Invalid --visibility" ? "Choose Private or Public." : `${error.message}.`;
      return createRoomPage(login, draft, { message, status: 400 });
    }
    throw error;
  }
  return redirect("/rooms/" + encodeURIComponent(draft.room));
}

async function handleBoard(request: Request, url: URL, db: D1, room: string, githubId: string, login: string, providerLogin: string) {
  const filter = url.searchParams.get("project");
  const project = filter === "all" ? null : filter;
  const filters = { q: url.searchParams.get("q") ?? "", status: url.searchParams.get("status") ?? "",
    owner: url.searchParams.get("owner") ?? "", tag: url.searchParams.get("tag")?.trim().toLowerCase() ?? "", expanded: url.searchParams.getAll("expand") };
  const actor = accountActor(githubId, "web");
  const board = await memberRoomBoard(db, githubId, room, project);
  if (!board) return webMessage("Room not found", "This room may be unavailable to your account.", 404, login);
  if (project && !board.projects.some(item => item.id === project)) {
    return roomBoardPage(login, board, null, { message: "That project is unavailable. Choose a project from the list.", status: 404 }, actor, filters);
  }
  if (request.method === "GET") return roomBoardPage(login, board, project, undefined, actor, filters);
  if (board.room.status === "closed") return roomBoardPage(login, board, project, { message: "This room is closed.", status: 409 }, actor, filters);

  const form = await request.formData().catch(() => null);
  if (!form) return roomBoardPage(login, board, project, { message: "Enter the board details and try again.", status: 400 }, actor, filters);
  const action = formText(form, "action");
  const draft = { action, name: formText(form, "name"), title: formText(form, "title"),
    description: formText(form, "description"), project: formText(form, "project") };
  const fail = (message: string, status: number) => roomBoardPage(login, board, project, { ...draft, message, status }, actor, filters);
  const handle = board.room.handle;
  const contextParams = () => {
    const params = new URLSearchParams();
    if (project !== null) params.set("project", project);
    if (filters.q) params.set("q", filters.q);
    if (filters.status) params.set("status", filters.status);
    if (filters.owner) params.set("owner", filters.owner);
    if (filters.tag) params.set("tag", filters.tag);
    for (const id of filters.expanded) params.append("expand", id);
    return params;
  };
  const contextQuery = contextParams().toString();
  const formUrl = `${roomBoardUrl(handle)}${contextQuery ? `?${contextQuery}` : ""}`;
  const boardRedirect = (expand?: string, projectOverride?: string) => {
    const params = contextParams();
    if (projectOverride !== undefined) params.set("project", projectOverride);
    else if (project !== null) params.set("project", project);
    if (expand) { params.delete("expand"); params.append("expand", expand); }
    const query = params.toString();
    return redirect(`${roomBoardUrl(handle)}${query ? `?${query}` : ""}`);
  };
  if (action === "task_status") {
    const task = formText(form, "task");
    if (!task) return fail("Choose a task to update.", 400);
    if (board.tasks.find(item => item.id === task)?.is_container) {
      return fail("Container status comes from its children. Change an individual child instead.", 400);
    }
    if (!board.tasks.some(item => item.id === task)) {
      return fail("The task changed before it could be updated. Refresh the board to see its current state.", 409);
    }
    const lane = boardStatus(formText(form, "status"));
    if (!lane) return fail("Choose a lane to move the task to.", 400);
    if ((lane === "review" || lane === "blocked") && !draft.description) {
      return fail(lane === "review"
        ? "Summarize the work and the validation evidence for the review."
        : "Describe what is blocking the task so the room can help.", 400);
    }
    if (!await setBoardTaskStatus(db, room, githubId, login, task, lane, draft.description || null)) {
      return fail("Only the room owner or a content moderator can set a task status directly.", 403);
    }
    return boardRedirect();
  }
  if (action === "task_claim" || action === "task_block" || action === "task_submit" || action === "task_unblock") {
    const task = formText(form, "task");
    if (!task) return fail("Choose a task to update.", 400);
    if (board.tasks.find(item => item.id === task)?.is_container) {
      return fail("Container status comes from its children. Choose an individual child instead.", 400);
    }
    if ((action === "task_block" || action === "task_submit" || action === "task_unblock") && !draft.description) {
      return fail(action === "task_block"
        ? "Describe what is blocking the task so the room can help."
        : action === "task_unblock" ? "Explain how the blocker was resolved."
        : "Summarize the work and the validation evidence for the review.", 400);
    }
    const updated = action === "task_claim" ? await claimBoardTask(db, room, githubId, login, task)
      : action === "task_unblock" ? await unblockBoardTask(db, room, githubId, login, task, draft.description)
      : await statusBoardTask(db, room, githubId, login, task, action === "task_block" ? "blocked" : "review", draft.description);
    if (!updated) return fail("The task changed before it could be updated. Refresh the board to see its current state.", 409);
    return boardRedirect();
  }
  if (action === "create_project") {
    if (!draft.name || draft.name.length > 100) return fail("Enter a project name with 1 to 100 characters.", 400);
    const id = await createRoomProject(db, room, githubId, login, draft.name);
    return id ? boardRedirect(undefined, id) : fail("The project could not be created. Try a different project name.", 409);
  }
  const assignedProject = board.projects.find(item => item.id === draft.project) ?? null;
  if (draft.project && !assignedProject) return fail("Choose a project in this room.", 400);
  if (action === "create_task") {
    if (!draft.title) return fail("Enter a task title.", 400);
    const created = await createBoardTask(db, room, githubId, login, draft.title, draft.description, assignedProject?.id ?? null);
    return created ? boardRedirect()
      : fail("The room or project changed. Refresh the board and try again.", 409);
  }
  if (action === "move_task") {
    const task = formText(form, "task");
    if (!task) return fail("Choose a task to move.", 400);
    const alreadyAssigned = board.tasks.some(item => item.id === task && item.project_id === (assignedProject?.id ?? null));
    if (alreadyAssigned || await moveBoardTask(db, room, githubId, login, task, assignedProject)) {
      return boardRedirect();
    }
    return fail("The task could not be moved. Refresh the board and try again.", 409);
  }
  if (action === "archive_task") {
    const task = formText(form, "task");
    if (!task) return fail("Choose a task to archive.", 400);
    if (await archiveBoardTask(db, room, githubId, login, task)) return boardRedirect();
    return fail("The task could not be archived. Refresh the board and try again.", 409);
  }
  if (action === "create_child") {
    const task = formText(form, "task");
    if (!task) return fail("Choose a parent task.", 400);
    if (!draft.title) return fail("Enter a child task title.", 400);
    try {
      await execute(db, "task_create", { room, actor, title: draft.title, description: draft.description,
        parent: task, "is-container": form.get("is_container") === "1" },
        { accountId: githubId, login, actor }, undefined, "web");
    } catch (error) {
      if (!(error instanceof LoungeError)) throw error;
      return fail(error.message, 400);
    }
    return boardRedirect(task);
  }
  if (action === "move_parent") {
    const task = formText(form, "task");
    if (!task) return fail("Choose a task to move.", 400);
    const parent = formText(form, "parent");
    try {
      await execute(db, "task_move", { room, actor, task, parent: parent || null },
        { accountId: githubId, login, actor }, undefined, "web");
    } catch (error) {
      if (!(error instanceof LoungeError)) throw error;
      return fail(error.message, 400);
    }
    return boardRedirect(parent || undefined);
  }
  return fail("Choose a board action.", 400);
}

async function handleArchive(request: Request, url: URL, db: D1, room: string, githubId: string, login: string, providerLogin: string) {
  const query = url.searchParams.get("q")?.trim() ?? "";
  if (query.length > 200) {
    return webMessage("Search is too long", "Search archived stories with up to 200 characters.", 400, login);
  }
  const archive = await memberRoomArchive(db, githubId, room, query);
  if (!archive) {
    return webMessage("Archive unavailable", "The archive is visible to the room owner and moderators with the content permission.", 404, login);
  }
  if (request.method === "GET") return roomArchivePage(login, archive, query);
  if (archive.room.status === "closed") {
    return roomArchivePage(login, archive, query, { message: "This room is closed.", status: 409 });
  }
  const form = await request.formData().catch(() => null);
  if (!form) return roomArchivePage(login, archive, query, { message: "Enter the archive details and try again.", status: 400 });
  if (formText(form, "action") === "restore_task") {
    const task = formText(form, "task");
    if (!task) return roomArchivePage(login, archive, query, { message: "Choose a story to restore.", status: 400 });
    if (await restoreBoardTask(db, room, githubId, login, task)) {
      return redirect(roomArchiveUrl(archive.room.handle, query));
    }
    return roomArchivePage(login, archive, query, { message: "The story could not be restored. Refresh the archive and try again.", status: 409 });
  }
  return roomArchivePage(login, archive, query, { message: "Choose an archive action.", status: 400 });
}

async function handleRoomSettings(request: Request, db: D1, roomId: string, githubId: string, login: string, providerLogin: string) {
  const room = await ownerRoomSettings(db, githubId, roomId);
  if (!room) return webMessage("Room settings unavailable", "Only the room owner can edit the name and handle.", 404, login);
  if (request.method === "GET") return roomSettingsPage(login, room);
  const form = await request.formData().catch(() => null);
  const briefField = (name: "product-requirement" | "expected-output" | "background" | "out-of-scope" | "done-looks-like") =>
    form.has(name) ? formText(form, name) : room[name];
  const draft = form ? { name: formText(form, "name"), handle: formText(form, "handle"),
    goal: form.has("goal") ? formText(form, "goal") : room.goal,
    "product-requirement": briefField("product-requirement"), "expected-output": briefField("expected-output"),
    background: briefField("background"), "out-of-scope": briefField("out-of-scope"), "done-looks-like": briefField("done-looks-like"),
    context: form.has("context") ? formText(form, "context") : room.context } : room;
  if (!form || !draft.name || !draft.handle || !draft.goal) {
    return roomSettingsPage(login, room, draft, { message: "Enter a display name, room handle, and goal.", status: 400 });
  }
  try {
    const changes = { ...Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== room[key as keyof typeof room])), handle: draft.handle };
    await execute(db, "room_update", { room: roomId, ...changes },
      { accountId: githubId, login, actor: accountActor(githubId, "web") }, undefined, "web");
  } catch (error) {
    if (!(error instanceof LoungeError)) throw error;
    const status = error.code === "conflict" ? 409 : error.code === "invalid_request" ? 400 : 403;
    return roomSettingsPage(login, room, draft, { message: error.message, status });
  }
  return redirect(`/rooms/${encodeURIComponent(draft.handle.toLowerCase())}`);
}

async function handleRoomMembers(request: Request, url: URL, db: D1, roomId: string, githubId: string, login: string, providerLogin: string,
  env: OAuthEnv, fetcher: typeof fetch) {
  const roster = await roomMembershipRoster(db, githubId, roomId);
  if (!roster) return webMessage("Room not found", "This room view may be unavailable to your account.", 404, login);
  const canInvite = roster.room.role === "owner" || roster.room.grants?.split(",").includes("members");
  const [links, targetLabels, direct] = canInvite ? await Promise.all([roomInviteLinks(db, roomId, githubId), targetedInviteLabels(db, env, roomId, githubId), sentDirectInvites(db, roomId, githubId)])
    : [[] as Awaited<ReturnType<typeof roomInviteLinks>>, new Map<string, string>(), [] as Awaited<ReturnType<typeof sentDirectInvites>>];
  if (request.method === "GET") return roomMembersPage(login, roster, undefined, links, targetLabels, direct);
  const form = await request.formData().catch(() => null);
  const fail = (message: string, status: number, github = "") =>
    roomMembersPage(login, roster, { message, status, github }, links, targetLabels, direct);
  if (!form) return fail("Enter the invitation details and try again.", 400);
  const action = formText(form, "action");
  const github = formText(form, "github");
  const errorStatus = (error: LoungeError) =>
    error.code === "conflict" ? 409 : error.code === "not_found" ? 404 : error.code === "forbidden" ? 403 : 400;
  const account = { accountId: githubId, login, actor: accountActor(githubId, "web") };
  if (["create_link", "invite_email", "invite_username", "resend_targeted", "resend_link"].includes(action)) {
    if (!canInvite) return fail("Inviting requires the members permission", 403);
    try {
      const targeted = action === "resend_targeted" || action === "resend_link" ? { resend: formText(form, "invitation") }
        : action === "invite_email" || action === "invite_username" ? { target: await resolveInviteTarget(db, env,
          roomId, action === "invite_email" ? "email" : "username", formText(form, "target")) } : undefined;
      const created = await execute(db, "room_invite_link_create", { room: roomId }, account, undefined, "web", targeted) as
        { invitation: string; path: string; expires_at: string; targeted?: boolean };
      const linkPage = inviteLinkCreatedPage(login, {
        room: roster.room.name, url: url.origin + created.path, expiresAt: created.expires_at,
        back: `/rooms/${encodeURIComponent(roster.room.handle)}/members`,
        targeted: created.targeted ?? Boolean(targeted && "target" in targeted),
      });
      // The one-time URL is in the DOM; keep the token-bearing page no-referrer.
      linkPage.headers.set("Referrer-Policy", "no-referrer");
      return linkPage;
    } catch (error) {
      if (!(error instanceof LoungeError)) throw error;
      return fail(error.message, errorStatus(error));
    }
  }
  if (action === "revoke_link") {
    const invitation = formText(form, "invitation");
    if (!invitation) return fail("Choose an invitation link to revoke.", 400);
    try {
      await execute(db, "room_invite_link_revoke", { room: roomId, invitation }, account, undefined, "web");
    } catch (error) {
      if (!(error instanceof LoungeError)) throw error;
      return fail(error.message, errorStatus(error));
    }
    return redirect(`/rooms/${encodeURIComponent(roster.room.handle)}/members`);
  }
  if (action === "resend_direct" || action === "revoke_direct") {
    if (!canInvite) return fail("Inviting requires the members permission", 403);
    const invitation = formText(form, "invitation");
    if (!invitation) return fail("Choose a pending invitation.", 400);
    try {
      await execute(db, action === "resend_direct" ? "room_invite_resend" : "room_invite_revoke",
        { room: roomId, github: "invitee" }, account, undefined, "web", undefined, invitation);
    } catch (error) {
      if (!(error instanceof LoungeError)) throw error;
      return fail(error.message, errorStatus(error));
    }
    return redirect(`/rooms/${encodeURIComponent(roster.room.handle)}/members`);
  }
  if (action !== "invite" && action !== "resend" && action !== "revoke") return fail("Choose an invitation action.", 400, github);
  if (!github) return fail("Enter a GitHub username.", 400);
  const method = action === "invite" ? "room_invite" : action === "resend" ? "room_invite_resend" : "room_invite_revoke";
  const findGitHubUser = async (username: string) => {
    const headers = new Headers({ Accept: "application/vnd.github+json", "User-Agent": "Lounge" });
    if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
      headers.set("Authorization", `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`);
    }
    let response: Response;
    try {
      response = await fetcher(`https://api.github.com/users/${encodeURIComponent(username)}`,
        { headers, redirect: "manual", signal: AbortSignal.timeout(8000) });
    } catch {
      throw new LoungeError("github_unavailable", "Could not reach GitHub to look up the account. Try again shortly.");
    }
    if (response.status === 404) throw new LoungeError("not_found", "GitHub username was not found");
    if (!response.ok) {
      throw new LoungeError("github_unavailable", "GitHub could not look up the account. Try again shortly.");
    }
    const user = await response.json().catch(() => null);
    if (!user || !Number.isSafeInteger(user.id) || user.id < 1 || typeof user.login !== "string" || typeof user.type !== "string") {
      throw new LoungeError("github_unavailable", "GitHub did not return a valid account. Try again shortly.");
    }
    if (user.type !== "User") throw new LoungeError("invalid_request", "Invite an individual GitHub account");
    return { id: String(user.id), login: user.login as string };
  };
  try {
    await execute(db, method, { room: roomId, github },
      account, findGitHubUser, "web");
  } catch (error) {
    if (!(error instanceof LoungeError)) throw error;
    const status = error.code === "conflict" ? 409 : error.code === "not_found" ? 404 : error.code === "forbidden" ? 403 : 400;
    return fail(error.message, status, github);
  }
  return redirect(`/rooms/${encodeURIComponent(roster.room.handle)}/members`);
}

async function handleRoomKnowledge(request: Request, url: URL, db: D1, room: string, githubId: string, login: string, providerLogin: string) {
  const actor = accountActor(githubId, "web");
  const query = url.searchParams.get("q")?.trim() ?? "";
  const entry = url.searchParams.get("entry") || null;
  let searchError: string | undefined;
  try {
    validate("knowledge_search", { room, actor, query });
  } catch (error) {
    if (!(error instanceof LoungeError)) throw error;
    searchError = error.message;
  }
  const kb = await memberRoomKnowledge(db, githubId, room, searchError ? "" : query, entry);
  if (!kb) return webMessage("Room not found", "This room may be unavailable to your account.", 404, login);
  if (searchError) return roomKnowledgePage(login, kb, query.slice(0, 200), { message: searchError, status: 400 });
  if (entry && !kb.selected) return roomKnowledgePage(login, kb, query, { message: "Knowledge entry not found in this room.", status: 404 });
  if (request.method === "GET") return roomKnowledgePage(login, kb, query);
  const form = await request.formData().catch(() => null);
  const body = form?.get("body");
  const draft = { entry: form ? formText(form, "entry") : "", title: form ? formText(form, "title") : "",
    keywords: form ? formText(form, "keywords") : "", body: typeof body === "string" ? body : "" };
  if (!draft.title || !draft.body.trim()) {
    return roomKnowledgePage(login, kb, query, { message: "Enter a title and content.", status: 400, draft });
  }
  try {
    const saved = await execute(db, "knowledge_save", { room, actor, title: draft.title, keywords: draft.keywords, body: draft.body,
      ...(draft.entry ? { entry: draft.entry } : {}) }, { accountId: githubId, login, actor }, undefined, "web") as { id: string };
    return redirect(roomKnowledgeUrl(kb.room.handle, query, saved.id));
  } catch (error) {
    if (!(error instanceof LoungeError)) throw error;
    const status = error.code === "forbidden" ? 403 : error.code === "conflict" ? 409 : 400;
    return roomKnowledgePage(login, kb, query, { message: error.message, status, draft });
  }
}

const publicPolicyPaths = new Set(["/privacy", "/terms"]);

// Recipient flow for a one-time invitation link. GET never mutates. The
// sign-in and error pages are no-referrer; the confirmation form sends only
// the origin so same-origin POSTs pass the CSRF gate without leaking the link.
async function handleInvite(request: Request, db: D1, token: string, user: Record<string, unknown> | null,
  providers: readonly BrowserProvider[]) {
  const action = `/invite/${token}`;
  const noReferrer = (response: Response) => {
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
  };
  const unavailable = (login: string | null) => noReferrer(webMessage("Invitation unavailable",
    "This invitation link can no longer be used. Ask the room owner for a new one.", 404, login));
  if (!user) {
    if (request.method === "POST") {
      return noReferrer(webMessage("Sign in to continue",
        "Your session may have expired. Sign in again and open your invitation link to continue.", 401));
    }
    return noReferrer(inviteSignInPage(providers, action));
  }
  const account = { accountId: String(user.github_id), login: String(user.github_login) };
  const login = await accountUsername(db, account.accountId) ?? account.login;
  const preview = await previewRoomInviteLink(db, token, account.accountId);
  if (preview?.state === "wrong_account") {
    if (request.method === "POST") await redeemRoomInviteLink(db, token, account);
    return noReferrer(webMessage("Invitation for a different account",
      "Sign out and sign in with the account this invitation was sent to, then open the link again.", 403, login));
  }
  if (request.method === "POST") {
    const redemption = await redeemRoomInviteLink(db, token, account);
    if (!redemption) return unavailable(login);
    return redirect(`/rooms/${encodeURIComponent(redemption.room.handle)}${redemption.outcome === "joined" ? "?joined=1" : ""}`);
  }
  if (!preview) return unavailable(login);
  if (preview.state === "member") return redirect(`/rooms/${encodeURIComponent(preview.room.handle)}`);
  const confirmation = inviteAcceptPage(login, preview.room.name, action, preview.targeted);
  // Fetch's Origin-header algorithm serializes a non-CORS form POST's
  // origin as null under no-referrer, even for a same-origin form. With
  // strict-origin the browser sends the origin but never the token path.
  confirmation.headers.set("Referrer-Policy", "strict-origin");
  return confirmation;
}

// Verified-email linking confirmation. The pending request holds one proof
// (a fresh provider callback whose verified email matched); the browser
// session for the target account is the other. GET renders the single-use
// form; POST consumes it and attaches the identity to the canonical account.
async function handleLinkConfirmation(request: Request, db: D1, token: string, sessionHash: string | null,
  returnTo: string | null) {
  const pending = await findPendingLinkRequest(db, token);
  const expired = () => webMessage("Linking request expired",
    "This linking request was already used or has expired. Start over: sign in with your other provider and confirm again.", 404);
  if (!pending || pending.expired) return expired();
  const session = sessionHash ? await db.prepare(
    "SELECT github_id, github_login FROM web_sessions WHERE token_hash = ? AND expires_at > ?",
  ).bind(sessionHash, now()).first() as { github_id: string; github_login: string } | null : null;
  const login = session ? await accountUsername(db, session.github_id) ?? session.github_login : null;
  if (pending.merge) {
    const preview = await readMergePreview(db, token, sessionHash);
    if (request.method === "GET") {
      if (!session || !preview) return linkStartPage([pending.provider === "github" ? "google" : "github"], token, null, returnTo, true);
      return mergeConfirmPage(login, token, preview, returnTo);
    }
    if (!session || !preview) return webMessage("Confirm both accounts first", "Sign in with the other verified method to continue.", 409);
    const form = await request.formData().catch(() => null);
    const revision = form?.get("merge_revision");
    if (typeof revision !== "string" || await confirmSameEmailMerge(db, token, sessionHash, revision) !== "merged") {
      return webMessage("Account merge could not be completed", "The account proofs or room permissions changed. Reopen the confirmation and check the current details.", 409, login);
    }
    return redirect(returnTo ?? "/account?linked=1");
  }
  if (request.method === "POST") {
    if (!session) {
      return webMessage("Sign in to continue",
        "Your session may have expired. Sign in with your existing method and open the linking page again.", 401);
    }
    if (session.github_id !== pending.accountId) {
      return webMessage("This linking request belongs to a different account",
        "The browser session belongs to another Lounge account than the one being linked. For safety, sign in with the matching method and confirm from there.",
        409, login);
    }
    const outcome = await attachPendingIdentity(db, token);
    if (outcome.status === "not_found") return expired();
    if (outcome.status === "already_linked") {
      return webMessage("Already linked",
        "That sign-in method is already attached to a Lounge account.", 409, login);
    }
    // Resume the validated MCP connection or exact invitation path.
    return redirect(returnTo ?? "/account?linked=1");
  }
  if (!session) {
    // The user still has to prove the existing account: send them through
    // sign-in first, and this page returns as the confirmation form. The
    // validated /authorize restart rides along, so an MCP connection waiting
    // on this confirmation can resume after the proof sign-in.
    const link = `/auth/link/${token}${returnTo ? `?return=${encodeURIComponent(returnTo)}` : ""}`;
    return redirect(`/auth/web/sign-in?next=${encodeURIComponent(link)}`);
  }
  if (session.github_id !== pending.accountId) {
    return webMessage("This linking request belongs to a different account",
      "The browser session belongs to another Lounge account than the one being linked. For safety, sign in with the matching method and confirm from there.",
      409, login);
  }
  return linkConfirmPage(login, pending.provider, pending.accountId, pending.login, token, returnTo);
}

// The username belongs to the authenticated canonical account. The page
// also shows connected sign-in methods without exposing email fingerprints.
async function handleAccountPage(request: Request, url: URL, db: D1, accountId: string, login: string,
  providers: readonly BrowserProvider[], env: OAuthEnv, session: string | null) {
  let feedback: { status: number; message: string; draft: string } | undefined;
  if (request.method === "POST") {
    const form = await request.formData().catch(() => null);
    const input = form?.get("username");
    const draft = typeof input === "string" ? input : "";
    const result = await claimUsername(db, accountId, draft);
    if ("username" in result) return redirect("/account?saved=1");
    feedback = { status: result.status, message: result.message, draft: draft.slice(0, 30) };
  }
  const [identities, username, email] = await Promise.all([linkedIdentities(db, accountId), accountUsername(db, accountId),
    readAccountEmail(db, env, cookieValue(request, accountEmailCookie), session, accountId)]);
  return accountPage(login, providers, identities, url.searchParams.get("linked") === "1",
    username, url.searchParams.get("saved") === "1", feedback, email);
}

export function isWebRequest(url: URL) {
  return publicPolicyPaths.has(url.pathname) || url.pathname === "/rooms" || url.pathname === "/docs" || url.pathname === "/account" ||
    url.pathname.startsWith("/rooms/") || url.pathname.startsWith("/invite/") || url.pathname.startsWith("/auth/link/") ||
    url.pathname === "/auth/web/github" || url.pathname === "/auth/web/google" || url.pathname === "/auth/web/sign-in" ||
    url.pathname === "/auth/web/sign-out" ||
    (browserProviderForCallbackPath(url.pathname) !== null && url.searchParams.get("state")?.startsWith(statePrefix));
}

export async function handleWeb(
  request: Request, url: URL, env: OAuthEnv, enabled: boolean,
  fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init),
  invitationLog: InvitationLogWriter = writeInvitationLog,
) {
  const path = url.pathname;
  const requestId = crypto.randomUUID();
  const correlated = (response: Response) => {
    response.headers.set("X-Lounge-Request-Id", requestId);
    return response;
  };
  const signOut = path === "/auth/web/sign-out";
  const newRoom = path === createRoomPath;
  const [, slug, view, taskId] = roomPath.exec(path) ?? [];
  const inviteMatch = inviteLinkPath.exec(path);
  const linkMatch = linkPath.exec(path);
  const methods = signOut ? ["POST"] : newRoom || slug || inviteMatch || linkMatch || path === "/account" ? ["GET", "POST"] : ["GET"];
  if (!methods.includes(request.method)) return new Response(null, { status: 405, headers: { Allow: methods.join(", ") } });
  if (publicPolicyPaths.has(path)) return policyPage(path === "/privacy" ? "privacy" : "terms");
  if (!enabled && path !== "/") return webMessage("Web sign-in is unavailable", "Try again later or return to the Lounge homepage.", 503);
  if (request.method === "POST" && !sameOriginPost(request, url)) {
    if (inviteMatch) {
      const response = webMessage("Invitation could not be accepted",
        "Open the invitation link again in the same browser and choose Join. If the problem continues, ask the room owner for help.", 403);
      response.headers.set("Referrer-Policy", "no-referrer");
      return correlated(response);
    }
    return new Response(null, { status: 403 });
  }
  const db = env.DB;
  const providers = browserProviders(env);
  const signInProvider = /^\/auth\/web\/(github|google)$/.exec(path)?.[1] as BrowserProvider | undefined;
  const callbackProvider = browserProviderForCallbackPath(path);
  const session = enabled ? cookie(request, sessionCookie) : null;
  const sessionHash = session ? await hash(session) : null;

  try {
    if (signInProvider) {
      if (!providers.includes(signInProvider)) return new Response(null, { status: 404 });
      const next = url.searchParams.get("next") ?? "";
      const returnPath = returnPathAllowed(next) ? next : "/rooms";
      const verifier = random();
      const state = statePrefix + random();
      const callback = url.origin + browserCallbackPath(signInProvider);
      await db.batch([
        db.prepare("DELETE FROM web_logins WHERE expires_at <= ?").bind(now()),
        db.prepare("INSERT INTO web_logins (state_hash, verifier_hash, return_path, expires_at, provider) VALUES (?, ?, ?, ?, ?)").bind(
          await hash(state), await hash(verifier), returnPath, now() + loginLifetime, signInProvider),
      ]);
      return redirect(await browserAuthorizeUrl(signInProvider, env, callback, state, verifier), [setCookie(loginCookie, verifier, loginLifetime)]);
    }

    if (path === "/auth/web/sign-in") {
      // One Sign in control: a signed-in visitor goes to My rooms, a single
      // provider links straight through, and several providers get a choice.
      const next = url.searchParams.get("next") ?? "";
      const returnPath = returnPathAllowed(next) ? next : "";
      if (sessionHash && await db.prepare("SELECT github_id FROM web_sessions WHERE token_hash = ? AND expires_at > ?")
        .bind(sessionHash, now()).first()) {
        return redirect("/rooms");
      }
      if (providers.length === 1) {
        return redirect(`/auth/web/${providers[0]}${returnPath ? `?next=${encodeURIComponent(returnPath)}` : ""}`);
      }
      return signInChoicePage(providers, returnPath);
    }

    if (callbackProvider) {
      const state = url.searchParams.get("state") ?? "";
      const verifier = cookie(request, loginCookie);
      const pending = verifier && await db.prepare(`DELETE FROM web_logins
        WHERE state_hash = ? AND verifier_hash = ? AND provider = ? AND expires_at > ? RETURNING return_path`)
        .bind(await hash(state), await hash(verifier), callbackProvider, now()).first();
      if (!pending || typeof pending.return_path !== "string") {
        const provider = callbackProvider === "google" ? "Google" : "GitHub";
        return webMessage("Sign-in expired", `Start ${provider} sign-in again and finish it in the same browser.`, 400);
      }
      const cookies = [setCookie(loginCookie, "", 0)];
      const code = url.searchParams.get("code");
      if (!code || url.searchParams.has("error")) return redirect("/rooms", cookies);
      const callback = url.origin + browserCallbackPath(callbackProvider);
      const identity = await browserIdentity(callbackProvider, fetcher, env, callback, code, verifier);
      // The resolver fingerprints the provider email in memory. Only a
      // successful browser session may retain an encrypted copy for settings.
      const currentSession = sessionHash ? await db.prepare(
        "SELECT github_id, github_login FROM web_sessions WHERE token_hash = ? AND expires_at > ?",
      ).bind(sessionHash, now()).first() as { github_id: string; github_login: string } | null : null;
      const currentLogin = currentSession ? await accountUsername(db, currentSession.github_id) ?? currentSession.github_login : null;
      const resolved = await resolveHostedIdentity(db, env, providerIdentity(identity));
      if (resolved.status === "email_unverified") {
        return webMessage("Sign-in needs a verified email",
          `${providerLabel(callbackProvider)} did not confirm a verified primary email, so Lounge cannot create a new account for it. ` +
          "Existing accounts can still sign in as before; check the approved scopes for Lounge in your provider profile settings and try again.",
          403, currentLogin);
      }
      if (resolved.status === "email_conflict" ||
          (resolved.status === "link_required" && !resolved.merge && currentSession && currentSession.github_id !== resolved.accountId)) {
        return webMessage("This sign-in matches a different Lounge account",
          "The verified email on this sign-in already belongs to another Lounge account. For safety, Lounge will not link or merge accounts by itself. " +
          "Sign in with the matching method, or contact the maintainer if both accounts are yours.",
          409, currentLogin);
      }
      if (resolved.status === "link_required") {
        const returnTo = linkReturn(pending.return_path);
        if (resolved.merge) return linkStartPage(providers.filter(candidate => candidate !== callbackProvider), resolved.linkToken, null, returnTo, true);
        if (currentSession) {
          // Proof of both sides: the fresh provider callback above matched
          // the verified email, and the browser holds an active session for
          // the target account. The single-use form below attaches it and
          // resumes the MCP /authorize restart if the sign-in carried one.
          return linkConfirmPage(currentLogin, callbackProvider,
            resolved.accountId, resolved.login, resolved.linkToken, returnTo);
        }
        // No session: the matching email is one proof; the user now proves
        // the existing account by signing in with its method.
        return linkStartPage(providers.filter(candidate => candidate !== callbackProvider),
          resolved.linkToken, currentLogin, returnTo);
      }
      const token = random();
      const sealedEmail = await sealAccountEmail(env, identity.email, token, resolved.accountId);
      const newSessionHash = await hash(token);
      await db.batch([
        db.prepare("DELETE FROM web_sessions WHERE expires_at <= ? OR token_hash = ?").bind(now(), sessionHash),
        db.prepare("INSERT INTO web_sessions VALUES (?, ?, ?, ?)").bind(
          newSessionHash, resolved.accountId, resolved.login, now() + sessionLifetime),
      ]);
      await bindMergeProof(db, pending.return_path, resolved.accountId, newSessionHash, await emailFingerprint(env, identity.email), callbackProvider);
      return redirect(pending.return_path, [...cookies, setCookie(sessionCookie, token, sessionLifetime),
        setCookie(accountEmailCookie, sealedEmail, sealedEmail ? sessionLifetime : 0)]);
    }

    if (signOut) {
      if (sessionHash) await db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").bind(sessionHash).all();
      return redirect("/rooms", [setCookie(sessionCookie, "", 0), setCookie(accountEmailCookie, "", 0)]);
    }

    const lookupUser = () => sessionHash && db.prepare(
      "SELECT github_id, github_login FROM web_sessions WHERE token_hash = ? AND expires_at > ?",
    ).bind(sessionHash, now()).first();
    let user: Record<string, unknown> | null;
    if (path === "/") {
      try {
        user = await lookupUser();
      } catch {
        console.error("Could not load the homepage session");
        user = null;
      }
    } else {
      user = await lookupUser();
    }
    if (typeof user?.github_id === "string") user.github_id = await canonicalMergedAccount(db, user.github_id);
    if (path === "/") {
      const rooms = await publicRooms(db, "recent").catch(() => {
        console.error("Could not load public rooms for the homepage");
        return null;
      });
      return homepage(enabled, rooms, user ? {
        login: String(user.github_login), accountId: String(user.github_id), provider: accountProvider(String(user.github_id)),
        username: await accountUsername(db, String(user.github_id)).catch(() => null),
      } : null, providers);
    }
    if (path === "/docs") return docsPage(user ? await accountUsername(db, String(user.github_id)) ?? String(user.github_login) : null, await docsGuide());
    if (inviteMatch) return await handleInvite(request, db, inviteMatch[1], user, providers);
    if (linkMatch) return await handleLinkConfirmation(request, db, linkMatch[1], sessionHash,
      linkReturn(url.searchParams.get("return")));
    if (path === "/account") {
      if (!user) return request.method === "POST"
        ? webMessage("Sign in to continue", "Your session may have expired. Go to My rooms and sign in again.", 401)
        : roomsPage(null, [], [], "/account", providers);
      return await handleAccountPage(request, url, db, String(user.github_id), String(user.github_login), providers, env, session);
    }
    if (!slug && !newRoom && path !== "/rooms") return webMessage("Room not found", "Check the room address and try again.", 404);
    if (!user) return request.method === "POST"
      ? webMessage("Sign in to continue", "Your session may have expired. Go to My rooms and sign in again.", 401)
      : roomsPage(null, [], [], slug || newRoom ? path : undefined, providers);
    const githubId = String(user.github_id);
    const providerLogin = String(user.github_login);
    const username = await accountUsername(db, githubId);
    const login = username ?? providerLogin;
    if (newRoom) return request.method === "POST" ? await createRoom(request, db, githubId, login, providerLogin) : createRoomPage(login);
    if (!slug) {
      const listInvitations = async () => {
        const diagnostics = createInvitationDiagnostics("room_invitations", requestId, "web", {}, invitationLog);
        try {
          const invitations = await pendingRoomInvitations(db, githubId);
          diagnostics.completed({ invitations });
          return invitations;
        } catch (error) {
          diagnostics.failed(error);
          throw error;
        }
      };
      const [rooms, invitations] = await Promise.all([memberRooms(db, githubId), listInvitations()]);
      return correlated(roomsPage(login, rooms, invitations, undefined, providers, username));
    }
    const room = await findRoomHandle(db, slug);
    if (!view && !taskId && request.method === "POST" && url.searchParams.get("accept-invitation") === "1") {
      const result = room ? await acceptPendingRoomInvitation(db, room.id, githubId, providerLogin) : "unavailable";
      if (room && result === "joined") return redirect(`/rooms/${encodeURIComponent(room.handle)}?joined=1`);
      if (result === "already_joined") return webMessage("You’ve already joined this room", "Open it from My rooms.", 200, login);
      return webMessage("Invitation unavailable", `You’re signed in as @${login}. This invitation may have been revoked, expired, or sent to a different account. Check your sign-in or ask the room owner for a new invitation.`, 404, login);
    }
    if (!room) return webMessage("Room not found", "This room may be unavailable to your account.", 404, login);
    if (taskId) {
      const unavailable = () => webMessage("Task not found", "This task may be unavailable to your account.", 404, login);
      let id: string;
      try { id = decodeURIComponent(taskId); } catch { return unavailable(); }
      const task = await memberRoomTask(db, githubId, room.id, id);
      if (!task) return unavailable();
      const taskContext: TaskBoardContext = {
        fromBoard: url.searchParams.get("from") === "board",
        fromReview: url.searchParams.get("from") === "review",
        project: url.searchParams.has("project") ? url.searchParams.get("project") : null,
        q: url.searchParams.get("q") ?? "",
        status: url.searchParams.get("status") ?? "",
        owner: url.searchParams.get("owner") ?? "",
        tag: url.searchParams.get("tag")?.trim().toLowerCase() ?? "",
        expanded: url.searchParams.getAll("expand"),
      };
      const taskParams = new URLSearchParams();
      if (taskContext.fromBoard || taskContext.fromReview) taskParams.set("from", taskContext.fromReview ? "review" : "board");
      if (taskContext.project !== null) taskParams.set("project", taskContext.project);
      if (taskContext.q) taskParams.set("q", taskContext.q);
      if (taskContext.status) taskParams.set("status", taskContext.status);
      if (taskContext.owner) taskParams.set("owner", taskContext.owner);
      if (taskContext.tag) taskParams.set("tag", taskContext.tag);
      for (const expanded of taskContext.expanded) taskParams.append("expand", expanded);
      const taskPageUrl = `/rooms/${encodeURIComponent(room.handle)}/tasks/${encodeURIComponent(id)}${taskParams.size ? `?${taskParams}` : ""}`;
      const actor = accountActor(githubId, "web");
      if (request.method === "POST") {
        const form = await request.formData().catch(() => null);
        const action = form?.get("action");
        const submission = Number(form?.get("submission"));
        const message = formText(form ?? new FormData(), "message");
        if (task.is_container && (action === "task_status" || action === "task_submit" || action === "task_block" || action === "task_unblock")) {
          return webMessage("Container status is automatic", "Container status comes from its children. Change an individual child instead.", 400, login);
        }
        if (action === "edit_task") {
          const title = formText(form ?? new FormData(), "title");
          const description = formText(form ?? new FormData(), "description");
          const tags = typeof form?.get("tags") === "string" ? String(form.get("tags")) : undefined;
          if (!title || title.length > 200 || description.length > 4000 || (tags !== undefined && tags.length > 659)) {
            return webMessage("Task could not be edited", "Enter a title and description within the allowed limits, and up to 20 tags.", 400, login);
          }
          try {
            await execute(db, "task_update", { room: room.id, actor, task: id, title, description, ...(tags !== undefined ? { tags } : {}) },
              { accountId: githubId, login, actor }, undefined, "web");
          } catch (error) {
            if (!(error instanceof LoungeError)) throw error;
            return webMessage("Task could not be edited", error.message, error.code === "forbidden" ? 403 : 400, login);
          }
          return redirect(taskPageUrl);
        }
        if (action === "create_child") {
          const title = formText(form ?? new FormData(), "title");
          if (!title) return webMessage("Child task could not be created", "Enter a child task title.", 400, login);
          try {
            await execute(db, "task_create", { room: room.id, actor, title,
              description: formText(form ?? new FormData(), "description"), parent: id,
              "is-container": form?.get("is_container") === "1" }, { accountId: githubId, login, actor }, undefined, "web");
          } catch (error) {
            if (!(error instanceof LoungeError)) throw error;
            return webMessage("Child task could not be created", error.message, 400, login);
          }
          return redirect(`${taskPageUrl}#task-children`);
        }
        if (action === "move_parent") {
          const parent = formText(form ?? new FormData(), "parent");
          try {
            await execute(db, "task_move", { room: room.id, actor, task: id, parent: parent || null },
              { accountId: githubId, login, actor }, undefined, "web");
          } catch (error) {
            if (!(error instanceof LoungeError)) throw error;
            return webMessage("Task could not be moved", error.message, 400, login);
          }
          return redirect(taskPageUrl);
        }
        if (action === "note") {
          if (!message || message.length > 4000) return webMessage("Note could not be saved", "Enter a note of up to 4,000 characters.", 400, login);
          const saved = await noteRoomTask(db, githubId, login, room.id, id, message);
          if (!saved) return webMessage("Note could not be saved", "The task or room may be closed or unavailable.", 409, login);
          return redirect(`${taskPageUrl}#task-history`);
        }
        if (action === "task_submit" || action === "task_block" || action === "task_unblock") {
          const description = formText(form ?? new FormData(), "description");
          if (!description || description.length > 4000) {
            return webMessage("Task update could not be saved", action === "task_block"
              ? "Describe what is blocking the task so the room can help."
              : action === "task_unblock" ? "Explain how the blocker was resolved."
              : "Summarize the work and the validation evidence for the review.", 400, login);
          }
          const updated = action === "task_unblock" ? await unblockBoardTask(db, room.id, githubId, login, id, description)
            : await statusBoardTask(db, room.id, githubId, login, id, action === "task_block" ? "blocked" : "review", description);
          if (!updated) return webMessage("Task update failed", "The task changed before it could be updated. Reload the task and try again.", 409, login);
          return redirect(taskPageUrl);
        }
        if (action === "task_status") {
          const lane = boardStatus(formText(form ?? new FormData(), "status"));
          const note = formText(form ?? new FormData(), "description");
          if (!lane) return webMessage("Task status could not be saved", "Choose a status to move the task to.", 400, login);
          if ((lane === "review" || lane === "blocked") && !note) {
            return webMessage("Task status could not be saved", lane === "review"
              ? "Summarize the work and the validation evidence for the review."
              : "Describe what is blocking the task so the room can help.", 400, login);
          }
          const updated = await setBoardTaskStatus(db, room.id, githubId, login, id, lane, note || null);
          if (!updated) {
            return webMessage("Task status could not be saved",
              "Only the room owner or a content moderator can change a task status directly, and the task must still be active.", 403, login);
          }
          return redirect(taskPageUrl);
        }
        if (action === "move_task") {
          const project = formText(form ?? new FormData(), "project");
          const assigned = task.projects.find(item => item.id === project) ?? null;
          if (await moveBoardTask(db, room.id, githubId, login, id, assigned)) {
            return redirect(taskPageUrl);
          }
          return webMessage("Task could not be moved", "Reload the task and try again.", 409, login);
        }
        if ((action !== "approve" && action !== "changes") || !Number.isSafeInteger(submission) || submission < 1 || !message) {
          return webMessage("Review could not be saved", "Add a review note and try again.", 400, login);
        }
        if ((action === "approve" || task.is_container) && task.reviewBlockers.length) {
          return webMessage("Review cannot be completed", `Parent has incomplete or archived children: ${task.reviewBlockers.join(", ")}`, 409, login);
        }
        if (task.reviewUnavailable) return webMessage("Review is unavailable", task.reviewUnavailable, 409, login);
        const reviewed = await reviewRoomTask(db, githubId, login, room.id, id, submission,
          action === "approve" ? "complete" : "open", message);
        if (!reviewed) return webMessage("Review is out of date", "Reload the task to see its current status and submission.", 409, login);
        return redirect(taskContext.fromReview ? roomReviewsUrl(room.handle) : taskPageUrl);
      }
      // Nested ticket tree for this task: parent, children, move candidates
      // and counts come from task_show (PR 37) and the board task list.
      const treeBoard = await memberRoomBoard(db, githubId, room.id, null);
      const shown = await execute(db, "task_show", { room: room.id, actor, task: id },
        { accountId: githubId, login, actor }, undefined, "web").catch(() => null) as
        { parent_id?: string | null; depth?: number; is_container?: boolean;
          child_counts?: { total: number; complete: number; in_progress: number; open: number; review: number; blocked: number; archived: number };
          path?: string[] } | null;
      const boardTasks = treeBoard?.tasks ?? [];
      const descendants = new Set<string>();
      const stack = [id];
      while (stack.length) {
        const current = stack.pop()!;
        for (const child of boardTasks.filter(item => item.parent_id === current)) {
          if (descendants.has(child.id)) continue;
          descendants.add(child.id);
          stack.push(child.id);
        }
      }
      const parentId = shown?.parent_id ?? task.parent_id ?? null;
      const parent = parentId ? boardTasks.find(item => item.id === parentId) ?? null : null;
      const children = boardTasks.filter(item => item.parent_id === id);
      const path = shown?.path ?? (() => {
        const titles = [task.title];
        let current = parent;
        const seen = new Set<string>();
        while (current && !seen.has(current.id)) {
          seen.add(current.id);
          titles.unshift(current.title);
          current = current.parent_id ? boardTasks.find(item => item.id === current!.parent_id) ?? null : null;
        }
        return titles;
      })();
      const tree = {
        parent: parent ? { id: parent.id, title: parent.title } : null,
        children: children.map(child => ({ id: child.id, title: child.title, status: child.status })),
        candidates: boardTasks.filter(item => item.id !== id && !descendants.has(item.id))
          .map(item => ({ id: item.id, title: item.title })),
        path,
        depth: shown?.depth ?? (path.length - 1),
        isContainer: shown?.is_container ?? Boolean(task.is_container),
        childCounts: shown?.child_counts ?? {
          total: children.length,
          complete: children.filter(child => child.status === "complete").length,
          in_progress: children.filter(child => child.status === "in_progress").length,
          open: children.filter(child => child.status === "open").length,
          review: children.filter(child => child.status === "review").length,
          blocked: children.filter(child => child.status === "blocked").length,
          archived: 0,
        },
      };
      return roomTaskPage(login, room.handle, task, taskContext, tree);
    }
    if (view === "board") return await handleBoard(request, url, db, room.id, githubId, login);
    if (view === "reviews") {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET" } });
      const reviews = await memberRoomReviews(db, githubId, room.id);
      return reviews ? roomReviewsPage(login, reviews) : webMessage("Room not found", "This room may be unavailable to your account.", 404, login);
    }
    if (view === "archive") return await handleArchive(request, url, db, room.id, githubId, login);
    if (view === "knowledge") return await handleRoomKnowledge(request, url, db, room.id, githubId, login);
    if (view === "settings") return await handleRoomSettings(request, db, room.id, githubId, login);
    if (view === "members") return await handleRoomMembers(request, url, db, room.id, githubId, login, providerLogin, env, fetcher);
    const cursor = Number(url.searchParams.get("before"));
    const before = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : null;
    const detail = await memberRoomDetail(db, githubId, room.id, before);
    if (detail) {
      if (request.method === "POST") {
        const form = await request.formData().catch(() => null);
        if (form?.get("action") !== "brief_check") return roomPage(login, detail, before, url.searchParams.get("joined") === "1");
        const answers = { goal: formText(form, "goal"), requirement: formText(form, "requirement"),
          output: formText(form, "output"), role: formText(form, "role") };
        if (Object.values(answers).some(value => !value || value.length > 4000)) {
          return webMessage("Brief check could not be saved", "Write each part in your own words, up to 4,000 characters.", 400, login);
        }
        try {
          const actor = accountActor(githubId, "web");
          await execute(db, "room_brief_check", { room: room.id, actor, ...answers },
            { accountId: githubId, login, actor }, undefined, "web");
        } catch (error) {
          if (!(error instanceof LoungeError)) throw error;
          return webMessage("Brief check could not be saved", "The room may be closed or unavailable. Try again from My rooms.", 409, login);
        }
        return redirect(`/rooms/${encodeURIComponent(room.handle)}#first-join-check`);
      }
      return roomPage(login, detail, before, url.searchParams.get("joined") === "1");
    }
    const open = await joinableRoom(db, githubId, room.id);
    if (open) {
      if (request.method === "POST") {
        const form = await request.formData().catch(() => null);
        if (form?.get("action") !== "join") return roomJoinPage(login, open);
        try {
          const actor = accountActor(githubId, "web");
          await execute(db, "room_join", { room: room.id, actor },
            { accountId: githubId, login, actor }, undefined, "web");
        } catch (error) {
          if (!(error instanceof LoungeError)) throw error;
          return webMessage("Could not join the room", "This room may be closed or your invitation may have changed. Check My rooms.", 403, login);
        }
        return redirect("/rooms/" + encodeURIComponent(open.id) + "?joined=1");
      }
      return roomJoinPage(login, open);
    }
    return webMessage("Room not found", "This room may be unavailable to your account.", 404, login);
  } catch (error) {
    console.error("Lounge web request failed", error instanceof Error ? error.name : "Unknown error");
    return correlated(webMessage("Lounge is temporarily unavailable", "Return to My rooms and try again.", 502));
  }
}
