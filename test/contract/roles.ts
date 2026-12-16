import assert from "node:assert/strict";

export type RolesCredentials = Record<"owner" | "full" | "content" | "settings" | "members" | "member" | "joiner" | "google", string>;

type Attempt = { status: number; ok: boolean; code?: string; result?: any };

export async function verifyRoomRoles(origin: string, credentials: RolesCredentials) {
  const room = "roles-test";
  const call = (credential: string, method: string, args: object) =>
    fetch(origin + "/v1/operations", {
      method: "POST",
      headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
      body: JSON.stringify({ method, args }),
    });
  const attempt = async (who: keyof RolesCredentials, method: string, args: object): Promise<Attempt> => {
    const response = await call(credentials[who], method, args);
    const body = await response.json();
    return { status: response.status, ok: body.ok === true, code: body.code, result: body.result };
  };
  const succeeds = async (who: keyof RolesCredentials, method: string, args: object) => {
    const result = await attempt(who, method, args);
    assert.ok(result.ok, `${who} ${method} failed: ${JSON.stringify(result)}`);
    return result.result;
  };
  const fails = async (who: keyof RolesCredentials, method: string, args: object, code: string, status: number) => {
    const result = await attempt(who, method, args);
    assert.equal(result.status, status, `${who} ${method} status`);
    assert.equal(result.code, code, `${who} ${method} code`);
  };

  await succeeds("owner", "room_join", { room, actor: "github:101:api" });
  const ownerTask = await succeeds("owner", "task_create", { room, title: "Owner scratch task" });

  await succeeds("member", "room_join", { room, actor: "github:603:api" });
  const memberTask = await succeeds("member", "task_create", { room, title: "Member task" });
  await fails("member", "task_update", { room, task: ownerTask.id, description: "Not permitted" }, "conflict", 409);
  await succeeds("owner", "task_update", { room, task: ownerTask.id, description: "Author update" });
  await succeeds("content", "room_join", { room });
  await succeeds("content", "task_update", { room, task: ownerTask.id, description: "Moderator update" });
  await succeeds("member", "task_claim", { room, task: memberTask.id });
  await succeeds("member", "task_update", { room, task: memberTask.id, description: "Claimant update" });

  const kb = { room, title: "Architecture decisions", body: "Keep the public directory separate" };
  const reference = await succeeds("owner", "knowledge_save", kb);
  assert.equal((await succeeds("member", "knowledge_read", { room, entry: reference.id })).body, kb.body);
  await fails("member", "knowledge_save", kb, "forbidden", 403);
  await fails("content", "knowledge_save", kb, "forbidden", 403);
  await succeeds("full", "knowledge_save", { ...kb, entry: reference.id, body: "Use a dedicated directory query" });

  await fails("member", "knowledge_delete", { room, entry: reference.id }, "forbidden", 403);
  await fails("content", "knowledge_delete", { room, entry: reference.id }, "forbidden", 403);
  await fails("owner", "knowledge_delete", { room, entry: "no-such-entry" }, "not_found", 404);
  assert.equal((await succeeds("full", "knowledge_delete", { room, entry: reference.id })).deleted, true);
  await fails("full", "knowledge_read", { room, entry: reference.id }, "not_found", 404);

  await fails("member", "room_update", { room, goal: "Changed goal" }, "forbidden", 403);
  await fails("member", "project_create", { room, name: "Member project" }, "forbidden", 403);
  await fails("member", "task_archive", { room, task: ownerTask.id }, "forbidden", 403);

  // Settings-only and members-only moderators: each grant adds only its own column.
  await succeeds("settings", "room_join", { room });
  await succeeds("members", "room_join", { room });
  await succeeds("settings", "room_update", { room, goal: "Verify room roles" });
  await fails("settings", "room_update", { room, handle: "renamed-room" }, "forbidden", 403);
  await fails("members", "room_update", { room, goal: "Changed goal" }, "forbidden", 403);
  await fails("settings", "room_invite", { room, github: "plain-member" }, "forbidden", 403);
  await succeeds("members", "room_invite", { room, github: "plain-member" });
  await fails("settings", "project_create", { room, name: "Settings project" }, "forbidden", 403);
  await fails("members", "project_create", { room, name: "Members project" }, "forbidden", 403);
  await fails("settings", "task_archive", { room, task: ownerTask.id }, "forbidden", 403);
  await fails("members", "task_archive", { room, task: ownerTask.id }, "forbidden", 403);
  await fails("settings", "task_list", { room, archived: true }, "forbidden", 403);
  await fails("members", "task_list", { room, archived: true }, "forbidden", 403);
  const settingsKb = await succeeds("settings", "knowledge_save", { room, title: "Settings note", body: "Only settings moderators edit knowledge" });
  await fails("members", "knowledge_save", { room, title: "Members note", body: "Members moderators cannot edit knowledge" }, "forbidden", 403);
  await succeeds("settings", "knowledge_delete", { room, entry: settingsKb.id });
  // A moderator grants only what they hold, and only to a moderator below them.
  await succeeds("members", "room_mod_grant", { room, github: "plain-member", grants: "members" });
  await fails("members", "room_mod_grant", { room, github: "plain-member", grants: "content" }, "forbidden", 403);
  await fails("members", "room_mod_grant", { room, github: "mod-full", grants: "members" }, "forbidden", 403);
  await fails("settings", "room_mod_grant", { room, github: "plain-member", grants: "settings" }, "forbidden", 403);
  await succeeds("members", "room_mod_revoke", { room, github: "plain-member" });

  await succeeds("member", "task_archive", { room, task: memberTask.id });
  const memberList = await succeeds("member", "task_list", { room });
  assert.ok(memberList.tasks.some((task: any) => task.id === memberTask.id && task.archived === 1) === false,
    "Archived task should be hidden from a plain member");
  const moderatorList = await succeeds("content", "task_list", { room });
  assert.ok(moderatorList.tasks.some((task: any) => task.id === memberTask.id && task.archived === 1),
    "A content moderator should see archived tasks");
  await fails("member", "task_restore", { room, task: memberTask.id }, "forbidden", 403);
  await succeeds("content", "task_restore", { room, task: memberTask.id });

  await succeeds("full", "room_update", { room, name: "Roles test renamed" });
  // Names resolve for members; an outsider cannot use a private room's name.
  assert.equal((await succeeds("member", "room_show", { room: "Roles test renamed" })).id, room);
  assert.equal((await succeeds("member", "task_show", { room: "Roles test renamed", task: "Member task" })).id, memberTask.id);
  await fails("joiner", "room_show", { room: "Roles test renamed" }, "not_found", 404);
  await fails("full", "room_update", { room, handle: "roles_new" }, "forbidden", 403);
  await fails("content", "room_update", { room, name: "Nope" }, "forbidden", 403);

  const granted = await succeeds("full", "room_mod_grant", { room, github: "plain-member", grants: "content" });
  assert.equal(granted.grants, "content");
  assert.equal(granted.mod_rank, 5);
  await fails("content", "room_mod_grant", { room, github: "plain-member", grants: "members" }, "forbidden", 403);
  await fails("content", "room_mod_revoke", { room, github: "mod-full" }, "forbidden", 403);
  await succeeds("full", "room_mod_revoke", { room, github: "mod-content" });
  await fails("content", "task_delete", { room, task: ownerTask.id }, "forbidden", 403);

  await succeeds("member", "task_archive", { room, task: ownerTask.id });
  const project = await succeeds("member", "project_create", { room, name: "Roles project" });
  await succeeds("member", "task_move", { room, task: memberTask.id, project: project.project });
  await succeeds("member", "project_archive", { room, project: project.project });
  await fails("member", "project_delete", { room, project: project.project }, "conflict", 409);
  await succeeds("member", "task_move", { room, task: memberTask.id });
  await succeeds("member", "project_delete", { room, project: project.project });

  await succeeds("full", "task_delete", { room, task: memberTask.id });
  await fails("owner", "task_show", { room, task: memberTask.id }, "not_found", 404);

  await fails("full", "room_member_remove", { room, github: "plain-member" }, "conflict", 409);
  await succeeds("full", "room_mod_revoke", { room, github: "plain-member" });
  const claimed = await succeeds("member", "task_create", { room, title: "Claim released when banned" });
  const blocked = await succeeds("member", "task_create", { room, title: "Blocked claim released when banned" });
  await succeeds("member", "task_claim", { room, task: claimed.id });
  await succeeds("member", "task_claim", { room, task: blocked.id });
  await succeeds("member", "task_status", { room, task: blocked.id, status: "blocked", message: "Waiting for owner; next action: contact owner" });
  const removed = await succeeds("full", "room_member_remove", { room, github: "plain-member", ban: true });
  assert.equal(removed.banned, true);
  await fails("member", "room_show", { room }, "not_found", 404);
  for (const options of [{}, { all: true }]) {
    const bannedList = await succeeds("member", "room_list", options);
    assert.ok(!bannedList.rooms.some((item: any) => item.id === room), "Banned users should not discover a private room");
  }
  for (const [task, status] of [[claimed.id, "open"], [blocked.id, "blocked"]]) {
    const released = await succeeds("owner", "task_show", { room, task });
    assert.equal(released.owner, null);
    assert.equal(released.status, status);
    assert.equal(released.activity.at(-1).kind, status === "blocked" ? "task_blocked" : "task_released");
  }
  const roomInfo = await succeeds("owner", "room_show", { room });
  assert.ok(!roomInfo.members.some((member: any) => member.actor === "github:603:api"));
  await fails("full", "room_invite", { room, github: "plain-member" }, "conflict", 409);
  await succeeds("full", "room_unban", { room, github: "plain-member" });
  const invited = await succeeds("full", "room_invite", { room, github: "plain-member" });
  assert.equal(invited.access, "invited");
  await fails("content", "room_invite_resend", { room, github: "plain-member" }, "forbidden", 403);
  await fails("content", "room_invite_revoke", { room, github: "plain-member" }, "forbidden", 403);
  const resent = await succeeds("full", "room_invite_resend", { room, github: "plain-member" });
  assert.equal(resent.access, "invited");
  assert.equal(resent.resent, true);
  const resentMember = await succeeds("full", "room_invite_resend", { room, github: "mod-full" });
  assert.equal(resentMember.access, "member");
  await fails("full", "room_invite_revoke", { room, github: "mod-full" }, "conflict", 409);
  const revoked = await succeeds("full", "room_invite_revoke", { room, github: "plain-member" });
  assert.equal(revoked.access, "revoked");

  // One-time invitation links share the invitation gate and never expose
  // their secret through management operations.
  await fails("content", "room_invite_link_create", { room }, "forbidden", 403);
  await fails("content", "room_invite_link_list", { room }, "forbidden", 403);
  const link = await succeeds("members", "room_invite_link_create", { room });
  assert.equal(link.room, room);
  assert.match(link.path, /^\/invite\/[A-Za-z0-9_-]{43}$/);
  assert.match(link.expires_at, /^\d{4}-\d{2}-\d{2}T/);
  const linkList = await succeeds("members", "room_invite_link_list", { room });
  assert.ok(linkList.links.some((row: any) => row.id === link.invitation && row.status === "active"));
  assert.doesNotMatch(JSON.stringify(linkList), /invite\/[A-Za-z0-9_-]{43}|token_hash/);
  await fails("owner", "room_invite_link_revoke", { room, invitation: "not-a-uuid" }, "invalid_request", 400);
  await fails("members", "room_invite_link_revoke", { room, invitation: crypto.randomUUID() }, "not_found", 404);
  const revokedLink = await succeeds("members", "room_invite_link_revoke", { room, invitation: link.invitation });
  assert.equal(revokedLink.status, "revoked");
  await fails("members", "room_invite_link_revoke", { room, invitation: link.invitation }, "conflict", 409);

  // Google members are moderated through their Lounge account reference,
  // and their claims are released when they lose access, like anyone else.
  await succeeds("google", "room_join", { room });
  const googleTask = await succeeds("google", "task_create", { room, title: "Google member task" });
  await succeeds("google", "task_claim", { room, task: googleTask.id });
  await fails("settings", "room_mod_grant", { room, github: "google:9001", grants: "settings" }, "forbidden", 403);
  const googleGranted = await succeeds("full", "room_mod_grant", { room, github: "google:9001", grants: "content" });
  assert.equal(googleGranted.grants, "content");
  await succeeds("full", "room_mod_revoke", { room, github: "google:9001" });
  await fails("full", "room_mod_grant", { room, github: "google:9002", grants: "content" }, "not_found", 404);
  const googleRemoved = await succeeds("full", "room_member_remove", { room, github: "google:9001", ban: true });
  assert.equal(googleRemoved.banned, true);
  const googleFreed = await succeeds("owner", "task_show", { room, task: googleTask.id });
  assert.equal(googleFreed.owner, null);
  assert.equal(googleFreed.status, "open");
  await fails("google", "room_join", { room }, "not_found", 404);
  await succeeds("full", "room_unban", { room, github: "google:9001" });

  await fails("member", "room_join", { room, actor: "github:603:api" }, "not_found", 404);
  await fails("full", "room_invite", { room, github: "banned-user" }, "conflict", 409);
  await fails("content", "room_member_remove", { room, github: "mod-full" }, "forbidden", 403);
  await fails("content", "room_invite", { room, github: "another-user" }, "forbidden", 403);

  const journal = await succeeds("owner", "room_journal", { room });
  const kinds = new Set(journal.entries.map((entry: any) => entry.kind));
  for (const kind of ["room_mod_granted", "room_mod_revoked", "room_member_banned", "room_member_unbanned",
    "room_invited", "room_invite_revoked", "room_invite_link_created", "room_invite_link_revoked",
    "task_archived", "task_restored", "task_deleted", "task_project_changed",
    "project_created", "project_archived", "project_deleted"]) {
    assert.ok(kinds.has(kind), `The journal should record ${kind}`);
  }
  const renamed = await succeeds("owner", "room_update", { room, handle: "Room_Roles-2026" });
  assert.equal(renamed.id, "room_roles-2026");
  const oldHandle = await succeeds("owner", "room_show", { room });
  const newHandle = await succeeds("owner", "room_show", { room: "room_roles-2026" });
  assert.equal(oldHandle.id, newHandle.id);
  assert.equal(newHandle.name, "Roles test renamed");
  await fails("owner", "room_create", { room: "room_roles-2026", name: "Collision", goal: "Test the room collision", "product-requirement": "Build the change together in one room", "expected-output": "A reviewed pull request merged to main", background: "The team needs one shared place", "out-of-scope": "none", "done-looks-like": "The change is merged and the room agrees" }, "conflict", 409);
  await succeeds("owner", "room_update", { room, status: "closed" });
  await fails("owner", "room_invite_link_create", { room }, "conflict", 409);

  const publicRoom = { room: "public-join-test", name: "Public join", goal: "Try self-join together", "product-requirement": "Build the change together in one room", "expected-output": "A reviewed pull request merged to main", background: "The team needs one shared place", "out-of-scope": "none", "done-looks-like": "The change is merged and the room agrees", visibility: "public" };
  await succeeds("full", "room_create", publicRoom);
  // Link management is room-scoped: a link created in another room (the now
  // closed roles-test room) is invisible from the active public room.
  const publicLink = await succeeds("full", "room_invite_link_create", { room: publicRoom.room });
  assert.match(publicLink.path, /^\/invite\/[A-Za-z0-9_-]{43}$/);
  await fails("full", "room_invite_link_revoke", { room: publicRoom.room, invitation: link.invitation }, "not_found", 404);
  const openView = await succeeds("joiner", "room_show", { room: publicRoom.room });
  assert.equal(openView.self_join, 1);
  assert.equal(openView.access, "visitor");
  const listings = await succeeds("joiner", "room_list", {});
  assert.equal(listings.rooms.find((room: any) => room.id === publicRoom.room).self_join, 1);

  await succeeds("joiner", "room_join", { room: publicRoom.room, actor: "github:605:api" });
  const selfJoinTask = await succeeds("joiner", "task_create", { room: publicRoom.room, title: "Self-join task" });
  await succeeds("joiner", "task_claim", { room: publicRoom.room, task: selfJoinTask.id });
  const asMember = await succeeds("joiner", "room_list", {});
  assert.equal(asMember.rooms.find((room: any) => room.id === publicRoom.room).access, "member");

  await succeeds("full", "room_update", { room: publicRoom.room, "self-join": false });
  await succeeds("full", "room_member_remove", { room: publicRoom.room, github: "self-joiner" });
  const freed = await succeeds("full", "task_show", { room: publicRoom.room, task: selfJoinTask.id });
  assert.equal(freed.owner, null);
  assert.equal(freed.status, "open");
  await fails("joiner", "room_join", { room: publicRoom.room, actor: "github:605:api" }, "membership_required", 403);

  await succeeds("full", "room_update", { room: publicRoom.room, "self-join": true });
  await succeeds("joiner", "room_join", { room: publicRoom.room, actor: "github:605:api" });
  await succeeds("full", "room_member_remove", { room: publicRoom.room, github: "self-joiner", ban: true });
  await fails("joiner", "room_join", { room: publicRoom.room, actor: "github:605:api" }, "membership_required", 403);
}
