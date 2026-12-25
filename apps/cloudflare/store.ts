import { LoungeError, normalizeTaskTags, validate } from "../../packages/protocol";
import { accountActor, accountActorGlob, accountActorPrefix, hash } from "./auth";
import { missingBriefAnswers } from "../../packages/protocol/brief";
import { parseBrief } from "../../packages/protocol/brief";
import { InvitationError, type InvitationFailureReason } from "./observability";
import { knowledgeFields, knowledgePageSize, knowledgeSearch, knowledgeTerms, normalizeKnowledgeText,
  type KnowledgeEntry, type KnowledgeSummary } from "../../packages/protocol/knowledge";
import { rollupTasks, taskRollupFields, type RollupTask } from "../../packages/protocol/container-rollup";
import { liveLink, pendingTargetedInvite, targetIsSet, targetMatches, type InviteTarget } from "./targeted-invites";

type Value = string | number | null;
type Row = Record<string, unknown>;
type Result = { results: Row[]; meta: { changes: number } };
interface Statement {
  bind(...values: Value[]): Statement;
  first(): Promise<Row | null>;
  all(): Promise<Result>;
}
export interface D1 {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<Result[]>;
}

type Account = { accountId: string; login?: string; actor?: string };
type GitHubUser = { id: string; login: string };
type ActivitySource = "web" | "mcp" | "api";
type EventAuthor = { actor: string; source: ActivitySource; login: string | null };
const staleClaimTimeoutMs = 24 * 60 * 60 * 1000;
export type PublicRoom = { id: string; name: string; description: string };
export type MemberRoom = { id: string; handle: string; name: string; goal: string; context: string; status: string; visibility: string; role: string; grants: string | null; "product-requirement": string; "expected-output": string; background: string; "out-of-scope": string; "done-looks-like": string };
export type RoomTask = { title: string; description: string; status: string; owner: string | null; archived: number };
type RoomPerson = { github_id: string; github_login: string | null; username: string | null; role: string; grants: string | null };
type RoomParticipant = { actor: string; name: string };
type RoomEvent = {
  id: number; actor: string; actor_login: string | null; participant_name: string | null; kind: string; message: string | null;
  created_at: string; source: ActivitySource | null; task: string | null; task_title: string | null;
};

const joinedRooms = `FROM rooms r JOIN room_access a ON a.room = r.id
  WHERE a.github_id = ? AND a.role IN ('owner', 'member')`;
const memberFields = "r.id, coalesce(r.handle, r.id) AS handle, r.name, r.goal, r.context, r.status, r.visibility, a.role, a.grants, coalesce(r.product_requirement, '') AS \"product-requirement\", coalesce(r.expected_output, '') AS \"expected-output\", coalesce(r.background, '') AS background, coalesce(r.out_of_scope, '') AS \"out-of-scope\", coalesce(r.done_looks_like, '') AS \"done-looks-like\"";
const allowedRoom = `SELECT r.id ${joinedRooms} AND r.id = ?`;

// Resolve hosted actors to the current canonical username without rewriting stored identities.
function actorAccountJoin(actor: string) {
  const subject = `substr(${actor}, 8, instr(substr(${actor}, 8), ':') - 1)`;
  return `LEFT JOIN account_identities identity ON identity.provider = substr(${actor}, 1, 6)
    AND identity.subject = ${subject}
    LEFT JOIN accounts human ON human.id = identity.account_id`;
}
function actorDisplayName(actor: string, name: string, login = "NULL", source = "NULL") {
  return `CASE
    WHEN ${source} <> 'web' AND ${login} IS NOT NULL AND ${name} IS NOT NULL AND ${login} <> ${name}
      THEN ${login} || ' · ' || ${name} || CASE WHEN human.username IS NOT NULL THEN ' (@' || human.username || ')' ELSE '' END
    WHEN human.username IS NULL THEN coalesce(${login}, ${name}, ${actor})
    WHEN substr(${actor}, 8 + instr(substr(${actor}, 8), ':')) = 'web' OR ${source} = 'web' THEN '@' || human.username
    ELSE coalesce(${login}, ${name}, ${actor}) || ' (@' || human.username || ')' END`;
}

function memberRoomTree(db: D1, githubId: string, roomId: string) {
  return db.prepare(`SELECT id, parent_id, status, archived, is_container FROM tasks WHERE room IN (${allowedRoom})`).bind(githubId, roomId);
}

type AccessRow = { role: string; grants: string | null };

async function memberAccess(db: D1, githubId: string, roomId: string): Promise<AccessRow | null> {
  const row = await db.prepare("SELECT role, grants FROM room_access WHERE room = ? AND github_id = ?")
    .bind(roomId, githubId).first() as AccessRow | null;
  return row?.role === "owner" ? { role: "owner", grants: "settings,members,content" } : row ?? null;
}

function contentModerator(access: AccessRow | null) {
  return access?.role === "owner" || (access?.grants ?? "").split(",").includes("content");
}

function memberProjects(db: D1, githubId: string, roomId: string, moderator: number) {
  return db.prepare(`SELECT id, name, status FROM room_projects WHERE room IN (${allowedRoom})
    AND (? = 1 OR status = 'active') ORDER BY name`).bind(githubId, roomId, moderator);
}

export async function memberRooms(db: D1, githubId: string): Promise<MemberRoom[]> {
  const { results } = await db.prepare(`SELECT ${memberFields} ${joinedRooms}
    ORDER BY r.status = 'active' DESC, r.name COLLATE NOCASE, r.id`).bind(githubId).all();
  return results as MemberRoom[];
}

export type RoomInvitation = { id: string; name: string; visibility: string };
const invitationFields = "coalesce(r.handle, r.id) AS id, r.name, r.visibility";

export async function pendingRoomInvitations(db: D1, githubId: string): Promise<RoomInvitation[]> {
  const { results } = await db.prepare(`SELECT ${invitationFields}
    FROM rooms r LEFT JOIN room_access a ON a.room = r.id AND a.github_id = ?
    WHERE r.status = 'active' AND (a.role = 'invited' OR (a.role IS NULL AND EXISTS (
      SELECT 1 FROM room_invite_links l WHERE l.room = r.id AND ${liveLink} AND ${targetMatches})))
    ORDER BY r.name COLLATE NOCASE, r.id`).bind(githubId, githubId, githubId).all();
  return results as RoomInvitation[];
}

export async function joinableRoom(db: D1, githubId: string, roomId: string) {
  return await db.prepare(`SELECT ${invitationFields}, CASE WHEN a.role = 'invited' OR EXISTS (
      SELECT 1 FROM room_invite_links l WHERE l.room = r.id AND ${liveLink} AND ${targetMatches}) THEN 'invited' END AS role,
    CASE WHEN r.visibility = 'public' THEN r.public_description END AS public_description
    FROM rooms r LEFT JOIN room_access a ON a.room = r.id AND a.github_id = ?
    WHERE r.id = ? AND r.status = 'active'
      AND (a.role = 'invited' OR (a.role IS NULL AND ((r.visibility = 'public' AND r.self_join = 1) OR EXISTS (
        SELECT 1 FROM room_invite_links l WHERE l.room = r.id AND ${liveLink} AND ${targetMatches}))))`)
    .bind(githubId, githubId, githubId, roomId, githubId, githubId).first() as (RoomInvitation & { role: "invited" | null; public_description: string | null }) | null;
}

export async function findRoomHandle(db: D1, handle: string) {
  return await db.prepare(`SELECT id, coalesce(handle, id) AS handle FROM rooms
    WHERE id = coalesce((SELECT room FROM room_aliases WHERE handle = ?), ?)`).bind(handle, handle.toLowerCase()).first() as
    { id: string; handle: string } | null;
}

// Name fallback for room lookup, scoped to rooms the caller can reach:
// their own memberships plus public active rooms (already listed publicly).
// Demo mode (no account) is the trusted shared-token mode used by local
// contract tests, so its name match is intentionally unscoped.
export async function findRoomName(db: D1, name: string, githubId?: string) {
  const { results } = await db.prepare(`SELECT r.id FROM rooms r WHERE r.name = ? COLLATE NOCASE
    AND (? IS NULL OR EXISTS (SELECT 1 FROM room_access a WHERE a.room = r.id AND a.github_id = ? AND a.role IN ('owner', 'member', 'invited'))
      OR (r.status = 'active' AND NOT EXISTS (SELECT 1 FROM room_access a WHERE a.room = r.id AND a.github_id = ? AND a.role = 'banned')
        AND EXISTS (SELECT 1 FROM room_invite_links l WHERE l.room = r.id AND ${liveLink} AND ${targetMatches}))
      OR (r.visibility = 'public' AND r.status = 'active'))`)
    .bind(name, githubId ?? null, githubId ?? null, githubId ?? null, githubId ?? null, githubId ?? null).all();
  const ids = [...new Set(results.map(row => row.id as string))];
  if (ids.length > 1) throw new LoungeError("conflict", `Several rooms are named "${name}"; use the room ID: ${ids.join(", ")}`);
  return ids[0] ?? null;
}

export async function ownerRoomSettings(db: D1, githubId: string, roomId: string) {
  return await db.prepare(`SELECT r.name, r.goal, r.context, coalesce(r.product_requirement, '') AS "product-requirement", coalesce(r.expected_output, '') AS "expected-output", coalesce(r.background, '') AS background, coalesce(r.out_of_scope, '') AS "out-of-scope", coalesce(r.done_looks_like, '') AS "done-looks-like", coalesce(r.handle, r.id) AS handle ${joinedRooms}
    AND r.id = ? AND a.role = 'owner'`).bind(githubId, roomId).first() as Pick<MemberRoom, "name" | "handle" | "goal" | "context" | "product-requirement" | "expected-output" | "background" | "out-of-scope" | "done-looks-like"> | null;
}

export async function memberRoomKnowledge(db: D1, githubId: string, roomId: string, query: string, entry: string | null) {
  const terms = knowledgeTerms(query);
  const [room, results, selected] = await db.batch([
    db.prepare(`SELECT ${memberFields} ${joinedRooms} AND r.id = ?`).bind(githubId, roomId),
    db.prepare(knowledgeSearch(terms, accountMember)).bind(roomId, roomId, githubId, ...terms),
    db.prepare(`SELECT ${knowledgeFields} FROM room_knowledge WHERE room = ? AND id = ? AND ${accountMember}`)
      .bind(roomId, entry, roomId, githubId),
  ]);
  const details = room.results[0] as MemberRoom | undefined;
  return details ? { room: details, entries: results.results.slice(0, knowledgePageSize) as KnowledgeSummary[],
    more: results.results.length > knowledgePageSize, selected: (selected.results[0] as KnowledgeEntry | undefined) ?? null } : null;
}

export type MemberRoomKnowledge = NonNullable<Awaited<ReturnType<typeof memberRoomKnowledge>>>;

export async function memberRoomDetail(db: D1, githubId: string, roomId: string, before: number | null) {
  const pageSize = 30;
  // The overview lists root tickets in development; a root's children are
  // summarised by childCounts so a parent never looks finished while a
  // child underneath is still open, blocked, or in review.
  const [room, tasks, openTasks, projects, people, participants, events, tree, briefCheck, statEvents] = await db.batch([
    db.prepare(`SELECT ${memberFields} ${joinedRooms} AND r.id = ?`).bind(githubId, roomId),
    db.prepare(`SELECT t.id, t.title, t.status, t.project_id, t.owner, t.parent_id, ${actorDisplayName("t.owner", "m.name")} AS owner_name
      FROM tasks t
      LEFT JOIN members m ON m.room = t.room AND m.actor = t.owner
      ${actorAccountJoin("t.owner")}
      WHERE t.room IN (${allowedRoom}) AND t.archived = 0 ORDER BY t.rowid`).bind(githubId, roomId),
    // First-join brief: the claimable tasks shown right after joining, capped at 20.
    db.prepare(`SELECT id, title FROM tasks WHERE room IN (${allowedRoom})
      AND status = 'open' AND archived = 0 AND is_container = 0 ORDER BY rowid LIMIT 20`).bind(githubId, roomId),
    memberProjects(db, githubId, roomId, 0),
    db.prepare(`SELECT ra.github_id, ra.github_login, a.username, CASE WHEN grants IS NOT NULL THEN 'moderator' ELSE role END AS role, grants
      FROM room_access ra LEFT JOIN accounts a ON a.id = coalesce(
        (SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = ra.github_id), ra.github_id)
      WHERE ra.room IN (${allowedRoom}) AND role IN ('owner', 'member')
      ORDER BY CASE WHEN role = 'owner' THEN 0 WHEN grants IS NOT NULL THEN 1 ELSE 2 END,
        github_login COLLATE NOCASE, github_id`).bind(githubId, roomId),
    db.prepare(`SELECT members.actor, ${actorDisplayName("members.actor", "members.name")} AS name FROM members
      ${actorAccountJoin("members.actor")} WHERE members.room IN (${allowedRoom}) ORDER BY name COLLATE NOCASE, members.actor`).bind(githubId, roomId),
    db.prepare(`SELECT activity.id, activity.actor, coalesce(human.username, activity.actor_login) AS actor_login,
      CASE WHEN human.username IS NOT NULL AND activity.source = 'web' THEN NULL ELSE members.name END AS participant_name, activity.kind, activity.message,
      activity.created_at, activity.source, activity.task, tasks.title AS task_title
      FROM activity LEFT JOIN tasks ON tasks.room = activity.room AND tasks.id = activity.task
      LEFT JOIN members ON members.room = activity.room AND members.actor = activity.actor
      ${actorAccountJoin("activity.actor")}
      WHERE activity.room IN (${allowedRoom}) AND activity.id < coalesce(?, 9223372036854775807)
      ORDER BY activity.id DESC LIMIT ?`).bind(githubId, roomId, before, pageSize + 1),
    memberRoomTree(db, githubId, roomId),
    // The joiner's latest first-join brief check, or null when none is recorded.
    db.prepare(`SELECT activity.id, activity.actor, activity.actor_login, activity.kind, activity.message,
      activity.created_at, activity.source
      FROM activity WHERE activity.room IN (${allowedRoom}) AND activity.kind = 'brief_check'
      AND activity.actor GLOB ? ORDER BY activity.id DESC LIMIT 1`).bind(githubId, roomId, accountActorGlob(githubId)),
    db.prepare(`SELECT activity.actor, activity.kind, activity.task, ${actorDisplayName("activity.actor", "members.name")} AS participant_name
      FROM activity LEFT JOIN members ON members.room = activity.room AND members.actor = activity.actor
      ${actorAccountJoin("activity.actor")}
      WHERE activity.room IN (${allowedRoom}) AND activity.kind IN ('task_claimed', 'task_taken_over', 'task_complete', 'task_changes_requested', 'task_blocked')
      ORDER BY activity.id`).bind(githubId, roomId),
  ]);
  const details = room.results[0] as MemberRoom | undefined;
  if (!details) return null;
  const history = events.results.slice(0, pageSize) as RoomEvent[];
  const rollups = rollupTasks(tree.results as RollupTask[]);
  const childCounts: RoomTaskChildCount[] = [];
  for (const [id, value] of rollups) {
    for (const [status, n] of Object.entries(value.childCounts)) {
      if (status !== "total" && n > 0) childCounts.push({ parent_id: id, status, n });
    }
  }
  type Stat = { actor: string; name: string; picked_up: number; one_shot_acceptances: number; rejections_for_rework: number; completed: number; blocked: number };
  const stats = new Map<string, Stat>();
  const owners = new Map<string, string>();
  const firstReview = new Set<string>();
  for (const row of statEvents.results) {
    const actor = String(row.actor);
    const name = String(row.participant_name ?? actor);
    const stat = stats.get(actor) ?? { actor, name, picked_up: 0, one_shot_acceptances: 0, rejections_for_rework: 0, completed: 0, blocked: 0 };
    stat.name = name;
    if (row.kind === "task_claimed" || row.kind === "task_taken_over") {
      stat.picked_up++;
      if (row.task) owners.set(String(row.task), actor);
    } else if (row.kind === "task_complete" || row.kind === "task_changes_requested") {
      const task = String(row.task ?? "");
      const owner = owners.get(task);
      if (owner && !firstReview.has(task)) {
        const ownerStat = stats.get(owner) ?? { actor: owner, name: owner, picked_up: 0, one_shot_acceptances: 0, rejections_for_rework: 0, completed: 0, blocked: 0 };
        if (row.kind === "task_complete") ownerStat.one_shot_acceptances++;
        else ownerStat.rejections_for_rework++;
        stats.set(owner, ownerStat);
        firstReview.add(task);
      }
      if (owner && row.kind === "task_complete") stats.get(owner)!.completed++;
    } else if (row.kind === "task_blocked") {
      const owner = owners.get(String(row.task ?? ""));
      if (owner) stats.get(owner)!.blocked++;
    }
    stats.set(actor, stat);
  }
  const modelStats = [...stats.values()].sort((a, b) => b.picked_up - a.picked_up || a.name.localeCompare(b.name));
  return {
    room: details, tasks: (tasks.results as RoomOverviewTask[]).map(task => ({ ...task, ...taskRollupFields(rollups.get(task.id)!) })), openTasks: openTasks.results as RoomOverviewTask[],
    projects: projects.results as RoomProject[], people: people.results as RoomPerson[],
    participants: participants.results as RoomParticipant[], history, modelStats,
    childCounts,
    briefCheck: (briefCheck.results[0] as RoomEvent | undefined) ?? null,
    older: events.results.length > pageSize ? history.at(-1)!.id : null,
  };
}

export async function roomMembershipRoster(db: D1, githubId: string, roomId: string) {
  const moderatorRoom = `${joinedRooms} AND r.id = ? AND (a.role = 'owner' OR a.grants IS NOT NULL)`;
  const invitationManager = `${joinedRooms} AND r.id = ? AND (a.role = 'owner' OR (',' || a.grants || ',') LIKE '%,members,%')`;
  const [room, roster] = await db.batch([
    db.prepare(`SELECT ${memberFields} ${moderatorRoom}`).bind(githubId, roomId),
    db.prepare(`SELECT ra.github_id, ra.github_login, a.username, CASE WHEN ra.grants IS NOT NULL THEN 'moderator' ELSE ra.role END AS role,
        ra.grants, ra.joined_at
      FROM room_access ra LEFT JOIN accounts a ON a.id = coalesce(
        (SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = ra.github_id), ra.github_id)
      WHERE ra.room IN (SELECT r.id ${moderatorRoom}) AND (ra.role IN ('owner', 'member')
        OR (ra.role = 'invited' AND ra.room IN (SELECT r.id ${invitationManager})))
      ORDER BY CASE WHEN ra.role = 'owner' THEN 0 WHEN ra.grants IS NOT NULL THEN 1 ELSE 2 END,
        ra.github_login COLLATE NOCASE, ra.github_id`).bind(githubId, roomId, githubId, roomId),
  ]);
  const details = room.results[0] as MemberRoom | undefined;
  const people = roster.results as (RoomPerson & { joined_at: string | null })[];
  return details ? { room: details, members: people.filter(person => person.role !== "invited"),
    invitations: people.filter(person => person.role === "invited") } : null;
}

export type RoomMembershipRoster = NonNullable<Awaited<ReturnType<typeof roomMembershipRoster>>>;

export type SentDirectInvite = {
  id: string; target_login: string | null; target_account_id: string | null; sent_by_name: string | null;
  sent_at: string | null; status: "pending" | "accepted" | "revoked"; status_at: string | null; accepted_by_name: string | null;
};

export async function sentDirectInvites(db: D1, room: string, manager: string): Promise<SentDirectInvite[]> {
  const { results } = await db.prepare(`SELECT d.id, coalesce(invitee.username, d.target_login) AS target_login, d.target_account_id, d.sent_at, d.status, d.status_at,
    coalesce(sender.username, d.sent_by_login, sender.login, d.sent_by_account) AS sent_by_name,
    CASE WHEN d.status = 'accepted' THEN coalesce(recipient.username, recipient.login, ra.github_login, d.target_login, d.accepted_by) END AS accepted_by_name
    FROM room_direct_invites d LEFT JOIN accounts sender ON sender.id = d.sent_by_account
    LEFT JOIN accounts invitee ON invitee.id = coalesce(
      (SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = d.target_account_id), d.target_account_id)
    LEFT JOIN accounts recipient ON recipient.id = d.accepted_by
    LEFT JOIN room_access ra ON ra.room = d.room AND ra.github_id = d.accepted_by
    WHERE d.room = ? AND EXISTS (SELECT 1 FROM room_access manager WHERE manager.room = d.room AND manager.github_id = ?
      AND (manager.role = 'owner' OR (manager.role = 'member' AND (',' || manager.grants || ',') LIKE '%,members,%')))
    ORDER BY d.sent_at DESC, d.id DESC`).bind(room, manager).all();
  return results as SentDirectInvite[];
}

// One-time bearer invitation links. The raw token (256 bits, URL-safe) is
// shown exactly once at creation; every stored and listed surface carries
// only its SHA-256 hash or the opaque management ID.
export type InviteLinkStatus = "active" | "redeemed" | "revoked" | "expired";
export type RoomInviteLink = {
  id: string; created_at: string; expires_at: string; status: InviteLinkStatus;
  created_by_name: string | null; redeemed_by_name: string | null; redeemed_at: string | null; revoked_at: string | null;
  last_failure_at: string | null; last_failure_reason: string | null;
};
export type InviteLinkRoom = { id: string; handle: string; name: string };
export type InviteLinkRedemption =
  | { outcome: "joined"; room: InviteLinkRoom }
  | { outcome: "member"; room: InviteLinkRoom }
  | null;
export type InviteLinkPreview =
  | { state: "available"; room: { name: string }; targeted?: boolean }
  | { state: "wrong_account" }
  | { state: "member"; room: InviteLinkRoom }
  | null;

const inviteLinkLifetime = 7 * 24 * 3600;
// 32 random bytes encode to 43 unpadded base64url characters, so the strict
// shape check doubles as the format gate before hashing a token.
const inviteLinkTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const epochSeconds = () => Math.floor(Date.now() / 1000);
const epochIso = (epoch: number) => new Date(epoch * 1000).toISOString();

export function generateInviteLinkToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// Domain-separated targeted hashes prevent older Worker versions, which only
// look up hash(token), from treating account-bound invitations as bearers.
const targetedTokenHash = (token: string) => hash(`lounge-targeted-invite-v1\n${token}`);

function inviteLinkStatus(row: { revoked_at: unknown; redeemed_at: unknown; expires_at: number }, current: number): InviteLinkStatus {
  if (row.revoked_at !== null) return "revoked";
  if (row.redeemed_at !== null) return "redeemed";
  return row.expires_at <= current ? "expired" : "active";
}

export async function roomInviteLinks(db: D1, roomId: string, manager?: string): Promise<RoomInviteLink[]> {
  const current = epochSeconds();
  const { results } = await db.prepare(`SELECT l.id, l.created_at, l.expires_at, l.redeemed_at, l.revoked_at, l.last_failure_at, l.last_failure_reason,
      coalesce(creator.username, creator.login, creator_access.github_login, l.created_by) AS created_by_name,
      CASE WHEN l.redeemed_by IS NOT NULL THEN coalesce(redeemer.username, redeemer.login, redeemer_access.github_login, l.redeemed_by) END AS redeemed_by_name
    FROM room_invite_links l
    LEFT JOIN accounts creator ON creator.id = l.created_by
    LEFT JOIN accounts redeemer ON redeemer.id = l.redeemed_by
    LEFT JOIN room_access creator_access ON creator_access.room = l.room AND creator_access.github_id = l.created_by
    LEFT JOIN room_access redeemer_access ON redeemer_access.room = l.room AND redeemer_access.github_id = l.redeemed_by
    WHERE l.room = ? AND (? IS NULL OR EXISTS (SELECT 1 FROM room_access manager WHERE manager.room = l.room AND manager.github_id = ?
      AND (manager.role = 'owner' OR (manager.role = 'member' AND (',' || manager.grants || ',') LIKE '%,members,%'))))
    ORDER BY l.created_at DESC, l.id DESC ${manager ? "" : "LIMIT 100"}`).bind(roomId, manager ?? null, manager ?? null).all();
  return results.map(row => ({
    id: row.id as string,
    created_at: epochIso(row.created_at as number),
    expires_at: epochIso(row.expires_at as number),
    status: inviteLinkStatus(row as { revoked_at: number | null; redeemed_at: number | null; expires_at: number }, current),
    created_by_name: row.created_by_name as string | null,
    redeemed_by_name: row.redeemed_by_name as string | null,
    redeemed_at: row.redeemed_at === null ? null : epochIso(row.redeemed_at as number),
    revoked_at: row.revoked_at === null ? null : epochIso(row.revoked_at as number),
    last_failure_at: row.last_failure_at === null ? null : epochIso(row.last_failure_at as number),
    last_failure_reason: row.last_failure_reason as string | null,
  }));
}

export async function previewRoomInviteLink(db: D1, token: string, accountId: string): Promise<InviteLinkPreview> {
  if (!inviteLinkTokenPattern.test(token)) return null;
  const link = await db.prepare(`SELECT l.room, l.expires_at, l.revoked_at, l.redeemed_at, r.name, r.handle, r.status AS room_status,
    ra.role AS account_role, ${targetIsSet} AS targeted, ${targetMatches} AS matches_target
    FROM room_invite_links l JOIN rooms r ON r.id = l.room
    LEFT JOIN room_access ra ON ra.room = l.room AND ra.github_id = ?
    WHERE l.token_hash IN (?, ?)`).bind(accountId, accountId, accountId, await hash(token), await targetedTokenHash(token)).first() as
    { room: string; expires_at: number; revoked_at: number | null; redeemed_at: number | null; name: string;
      handle: string | null; room_status: string; account_role: string | null; targeted: number; matches_target: number } | null;
  if (!link) return null;
  const room = { id: link.room, handle: link.handle ?? link.room, name: link.name };
  if (link.targeted && !link.matches_target) {
    return link.room_status === "active" && link.revoked_at === null && link.redeemed_at === null &&
      link.expires_at > epochSeconds() ? { state: "wrong_account" } : null;
  }
  if (link.account_role === "owner" || link.account_role === "member") return { state: "member", room };
  // Unavailable states (expired, revoked, used, closed room, banned account)
  // all read as null so a stranger holding a dead link learns nothing.
  if (link.room_status !== "active" || link.account_role === "banned" ||
      link.revoked_at !== null || link.redeemed_at !== null || link.expires_at <= epochSeconds()) return null;
  return { state: "available", room: { name: link.name }, ...(link.targeted ? { targeted: true } : {}) };
}

// Redeems a one-time invitation link for a signed-in hosted account. The
// conditional consume is the single-use gate: two concurrent eligible
// accounts race on `redeemed_at IS NULL`, and D1 runs the batch as one
// transaction, so exactly one wins. Rejected redemptions never consume.
export async function redeemRoomInviteLink(db: D1, token: string, account: { accountId: string; login: string }): Promise<InviteLinkRedemption> {
  if (!inviteLinkTokenPattern.test(token)) return null;
  const row = await db.prepare("SELECT token_hash FROM room_invite_links WHERE token_hash IN (?, ?)")
    .bind(await hash(token), await targetedTokenHash(token)).first();
  if (!row) return null;
  const tokenHash = String(row.token_hash);
  const result = await redeemInviteHash(db, tokenHash, account);
  if (!result) await recordInviteFailure(db, tokenHash, account.accountId);
  return result;
}

// Record only a known rejection against a specific stored link. The attempt
// is informational: the valid recipient can still use the link. No token,
// email, or attempted account is stored in the history.
async function recordInviteFailure(db: D1, tokenHash: string, accountId: string) {
  await db.prepare(`WITH attempt AS (SELECT CASE
      WHEN l.revoked_at IS NOT NULL THEN 'revoked'
      WHEN l.expires_at <= unixepoch() THEN 'expired'
      WHEN r.status <> 'active' THEN 'room_closed'
      WHEN ra.role = 'banned' THEN 'banned'
      WHEN ${targetIsSet} AND NOT coalesce(${targetMatches}, 0) THEN 'wrong_account'
      END AS reason FROM room_invite_links l JOIN rooms r ON r.id = l.room
      LEFT JOIN room_access ra ON ra.room = l.room AND ra.github_id = ? WHERE l.token_hash = ?)
    UPDATE room_invite_links SET last_failure_at = unixepoch(), last_failure_reason = (SELECT reason FROM attempt)
    WHERE token_hash = ? AND redeemed_at IS NULL AND (SELECT reason FROM attempt) IS NOT NULL`)
    .bind(accountId, accountId, accountId, tokenHash, tokenHash).all();
}

async function redeemInviteHash(db: D1, tokenHash: string, account: { accountId: string; login: string },
  author: EventAuthor = webAuthor(account.accountId, account.login)): Promise<InviteLinkRedemption> {
  const link = await db.prepare(`SELECT l.room, l.redeemed_by, r.handle, r.name, r.status AS room_status, ra.role AS account_role,
    ${targetIsSet} AS targeted, ${targetMatches} AS matches_target
    FROM room_invite_links l JOIN rooms r ON r.id = l.room
    LEFT JOIN room_access ra ON ra.room = l.room AND ra.github_id = ?
    WHERE l.token_hash = ?`).bind(account.accountId, account.accountId, account.accountId, tokenHash).first() as
    { room: string; redeemed_by: string | null; handle: string | null; name: string; room_status: string; account_role: string | null; targeted: number; matches_target: number } | null;
  if (!link || (link.targeted && !link.matches_target)) return null;
  const room = { id: link.room, handle: link.handle ?? link.room, name: link.name };
  if (link.account_role === "owner" || link.account_role === "member") {
    // Existing members follow the link to the room without consuming it;
    // a repeat POST after this account already redeemed it rejoins quietly.
    return { outcome: link.redeemed_by === account.accountId ? "joined" : "member", room };
  }
  if (link.room_status !== "active" || link.account_role === "banned") return null;
  // A spent link replayed by its original redeemer must stop here: the
  // consume below would fail, but the writes are gated only on redeemed_by,
  // so a redeemer who was later removed would be re-granted, and one
  // re-invited by username would be promoted, while the response claimed
  // success. Redirect to the room without touching anything.
  if (link.redeemed_by === account.accountId) return { outcome: "joined", room };
  // Every later statement re-checks the consume outcome so a lost race is a
  // no-op even without cross-statement branching.
  const consumed = `FROM room_invite_links l WHERE l.token_hash = ? AND l.redeemed_by = ?`;
  const actor = author.actor;
  const [claimed] = await db.batch([
    db.prepare(`UPDATE room_invite_links AS l SET redeemed_by = ?, redeemed_at = unixepoch()
      WHERE token_hash = ? AND revoked_at IS NULL AND redeemed_at IS NULL AND expires_at > unixepoch()
      AND (NOT ${targetIsSet} OR ${targetMatches})
      AND EXISTS (SELECT 1 FROM rooms WHERE id = l.room AND status = 'active')
      AND NOT EXISTS (SELECT 1 FROM room_access ra WHERE ra.room = l.room AND ra.github_id = ?
        AND ra.role IN ('owner', 'member', 'banned'))
      RETURNING room`).bind(account.accountId, tokenHash, account.accountId, account.accountId, account.accountId),
    db.prepare(`UPDATE room_access SET role = 'member', joined_at = coalesce(joined_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), github_login = ?
      WHERE room IN (SELECT room ${consumed}) AND github_id = ? AND role = 'invited'`)
      .bind(account.login, tokenHash, account.accountId, account.accountId),
    db.prepare(`INSERT INTO room_access (room, github_id, role, github_login, joined_at)
      SELECT l.room, ?, 'member', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ${consumed}
      AND NOT EXISTS (SELECT 1 FROM room_access ra WHERE ra.room = l.room AND ra.github_id = ?)
      ON CONFLICT(room, github_id) DO NOTHING`).bind(account.accountId, account.login, tokenHash, account.accountId, account.accountId),
    db.prepare(`INSERT INTO members (room, actor, name)
      SELECT l.room, ?, ? ${consumed}
      AND EXISTS (SELECT 1 FROM room_access ra WHERE ra.room = l.room AND ra.github_id = ? AND ra.role = 'member')
      ON CONFLICT(room, actor) DO NOTHING`).bind(actor, account.login, tokenHash, account.accountId, account.accountId),
    db.prepare(`INSERT INTO activity (room, task, actor, kind, message, source, actor_login)
      SELECT l.room, NULL, ?, 'room_invite_link_accepted', NULL, ?, ? ${consumed}
      AND NOT EXISTS (SELECT 1 FROM activity past WHERE past.room = l.room
        AND past.kind = 'room_invite_link_accepted' AND past.actor = ?)`)
      .bind(actor, author.source, account.login, tokenHash, account.accountId, actor),
  ]);
  if (!claimed.results[0]) return null;
  // Verify the resulting membership before reporting success. The guarded
  // inserts make a missing member row unreachable in practice; treating it
  // as unavailable is the safe response if it ever happens.
  const joined = await db.prepare(`SELECT coalesce(r.handle, r.id) AS handle, r.name FROM rooms r
    JOIN room_access a ON a.room = r.id AND a.github_id = ? AND a.role = 'member'
    WHERE r.id = (SELECT room FROM room_invite_links WHERE token_hash = ?)`)
    .bind(account.accountId, tokenHash).first() as { handle: string; name: string } | null;
  return joined ? { outcome: "joined", room: { id: link.room, handle: joined.handle, name: joined.name } } : null;
}

export type MemberRoomDetail = NonNullable<Awaited<ReturnType<typeof memberRoomDetail>>>;

export type RoomProject = { id: string; name: string; status: string };
type BoardTask = RoomTask & { id: string; project_id: string | null; owner_name: string | null; parent_id: string | null; is_container: number; tags: string[] };
export type RoomOverviewTask = { id: string; title: string; status: string; project_id: string | null; owner: string | null; owner_name: string | null; parent_id: string | null };
export type RoomTaskChildCount = { parent_id: string; status: string; n: number };

export type RoomTaskDetail = NonNullable<Awaited<ReturnType<typeof memberRoomTask>>>;

function reviewUnavailable(ready: boolean, container: boolean, childrenComplete: boolean, submission: number | null,
  submitter: string | null, viewer: string, closed: boolean) {
  if (closed) return "This room is closed. Reviews are read-only.";
  if (container && !childrenComplete) return "Waiting for all child approvals before the final container review.";
  if (!ready || !submission) return "Waiting for a current submission.";
  if (submitter === viewer) return "You submitted this work. Another participant must review it.";
  return null;
}

export async function memberRoomReviews(db: D1, githubId: string, roomId: string) {
  const [rooms, tree, rows] = await db.batch([
    db.prepare(`SELECT ${memberFields} ${joinedRooms} AND r.id = ?`).bind(githubId, roomId),
    memberRoomTree(db, githubId, roomId),
    db.prepare(`SELECT t.id, t.title, t.parent_id, parent.title AS parent_title, t.is_container,
      s.id AS submission_id, s.actor AS submitter,
      CASE WHEN s.source <> 'web' AND s.actor_login IS NOT NULL AND m.name IS NOT NULL AND s.actor_login <> m.name
        THEN s.actor_login || ' · ' || m.name ELSE coalesce(s.actor_login, m.name, s.actor) END AS submitter_name,
      s.created_at AS submitted_at
      FROM tasks t LEFT JOIN tasks parent ON parent.room = t.room AND parent.id = t.parent_id AND parent.archived = 0
      LEFT JOIN activity s ON s.id = (SELECT id FROM activity WHERE room = t.room AND task = t.id AND kind = 'task_review' ORDER BY id DESC LIMIT 1)
      LEFT JOIN members m ON m.room = t.room AND m.actor = s.actor
      WHERE t.room IN (${allowedRoom}) AND t.archived = 0 AND (t.status = 'review' OR t.is_container = 1)`).bind(githubId, roomId),
  ]);
  const room = rooms.results[0] as MemberRoom | undefined;
  if (!room) return null;
  const rollups = rollupTasks(tree.results as RollupTask[]);
  const viewer = accountActor(githubId, "web");
  const reviews = (rows.results as { id: string; title: string; parent_id: string | null; parent_title: string | null;
    is_container: number; submission_id: number | null; submitter: string | null; submitter_name: string | null; submitted_at: string | null }[])
    .filter(row => rollups.get(row.id)?.effectiveStatus === "review")
    .map(row => {
      const rollup = rollups.get(row.id)!;
      const fields = taskRollupFields(rollup);
      const unavailable = reviewUnavailable(fields.review_ready, rollup.derived, rollup.childrenComplete,
        row.submission_id, row.submitter, viewer, room.status === "closed");
      return { ...row, ...fields, unavailable,
        submitted_at: fields.review_ready ? row.submitted_at : null,
        submitter_name: fields.review_ready ? row.submitter_name : null };
    }).sort((a, b) => (a.submitted_at ?? "~").localeCompare(b.submitted_at ?? "~")
      || (a.submission_id ?? Number.MAX_SAFE_INTEGER) - (b.submission_id ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id));
  return { room, reviews };
}

export type MemberRoomReviews = NonNullable<Awaited<ReturnType<typeof memberRoomReviews>>>;

export async function memberRoomTask(db: D1, githubId: string, roomId: string, taskId: string) {
  const access = await memberAccess(db, githubId, roomId);
  const moderator = contentModerator(access) ? 1 : 0;
  const task = await db.prepare(`SELECT t.id, t.title, t.description, t.status, t.owner, t.archived, t.parent_id, t.is_container,
      p.name AS project, ${actorDisplayName("t.owner", "m.name")} AS owner_name, (SELECT status FROM rooms WHERE id = t.room) AS room_status,
      (SELECT id FROM activity a WHERE a.room = t.room AND a.task = t.id AND a.kind = 'task_review' ORDER BY id DESC LIMIT 1) AS submission_id,
      (SELECT message FROM activity a WHERE a.room = t.room AND a.task = t.id AND a.kind = 'task_review' ORDER BY id DESC LIMIT 1) AS submission
    FROM tasks t
    LEFT JOIN room_projects p ON p.id = t.project_id AND p.room = t.room
    LEFT JOIN members m ON m.room = t.room AND m.actor = t.owner
    ${actorAccountJoin("t.owner")}
    WHERE t.room IN (${allowedRoom}) AND t.id = ? AND (? = 1 OR t.archived = 0)`)
    .bind(githubId, roomId, taskId, moderator).first() as (RoomTask & { id: string; project: string | null; owner_name: string | null; submission_id: number | null; submission: string | null; parent_id: string | null; is_container: number; room_status: string }) | null;
  if (!task) return null;
  const [history, projects, tree, taskTags, creators] = await db.batch([
    db.prepare(`SELECT activity.id, activity.actor, coalesce(human.username, activity.actor_login) AS actor_login, activity.kind, activity.message, activity.created_at, activity.source FROM activity
      ${actorAccountJoin("activity.actor")} WHERE activity.room = ? AND activity.task = ? ORDER BY activity.id`).bind(roomId, taskId),
    db.prepare(`SELECT id, name FROM room_projects WHERE room = ? AND status = 'active' ORDER BY name`).bind(roomId),
    memberRoomTree(db, githubId, roomId),
    db.prepare("SELECT tag FROM task_tags WHERE room = ? AND task = ? ORDER BY tag").bind(roomId, taskId),
    db.prepare("SELECT actor FROM activity WHERE room = ? AND task = ? AND kind = 'task_created' ORDER BY id LIMIT 1").bind(roomId, taskId),
  ]);
  const roomTree = tree.results as RollupTask[];
  const roomRollups = rollupTasks(roomTree);
  const model = roomRollups.get(task.id)!;
  const rollup = taskRollupFields(model);
  const reviewBlockers = roomTree.filter(child => child.parent_id === task.id && (child.archived || roomRollups.get(child.id)?.effectiveStatus !== "complete")).map(child => child.id);
  const viewerActor = accountActor(githubId, "web");
  const submission = history.results.find(row => row.id === task.submission_id);
  const unavailable = reviewUnavailable(rollup.review_ready, model.derived, model.childrenComplete, task.submission_id,
    submission?.actor as string | null ?? null, viewerActor, task.room_status === "closed");
  const creator = creators.results[0];
  const canEdit = contentModerator(access) || (task.status === "in_progress" && task.owner === viewerActor) ||
    (task.status === "open" && !task.owner && creator?.actor === viewerActor);
  return { ...task, ...rollup, reviewBlockers, tags: taskTags.results.map(row => (row as { tag: string }).tag), canEdit, reviewUnavailable: unavailable, canReview: !unavailable && Boolean(access && ["owner", "member"].includes(access.role)), canStatus: !task.is_container && contentModerator(access), viewer_actor: viewerActor,
    projects: projects.results as { id: string; name: string }[], history: history.results as RoomEvent[] };
}

export async function reviewRoomTask(db: D1, githubId: string, login: string, roomId: string, taskId: string,
  submission: number, decision: "complete" | "open", message: string) {
  const author = webAuthor(githubId, login);
  const kind = decision === "complete" ? "task_complete" : "task_changes_requested";
  const [updated] = await db.batch([
    db.prepare(`UPDATE tasks SET status = ?, owner = NULL WHERE room = ? AND id = ? AND status = 'review' AND archived = 0
      AND EXISTS (SELECT 1 FROM activity a WHERE a.id = ? AND a.room = tasks.room AND a.task = tasks.id AND a.kind = 'task_review' AND a.actor <> ?)
      AND NOT EXISTS (SELECT 1 FROM activity newer WHERE newer.room = tasks.room AND newer.task = tasks.id
        AND newer.kind = 'task_review' AND newer.id > ?)
      AND (? = 'open' AND is_container = 0 OR NOT EXISTS (SELECT 1 FROM tasks child WHERE child.room = tasks.room AND child.parent_id = tasks.id AND ${incompleteChild}))
      AND EXISTS (SELECT 1 FROM rooms WHERE id = ? AND status = 'active')
      AND ${accountMember} RETURNING *`)
      .bind(decision, roomId, taskId, submission, author.actor, submission, decision, roomId, roomId, githubId),
    eventStatement(db, roomId, author, kind, taskId, message),
  ]);
  const reviewed = updated.results[0];
  if (reviewed && decision === "complete") await autoSubmitParent(db, roomId, reviewed.parent_id as string | null);
  if (reviewed && decision === "open") await reopenTaskAncestors(db, roomId, taskId, "reopened");
  return reviewed ?? null;
}

// Match the roll-up's final approval guard, including nested containers.
const incompleteChild = `(child.status <> 'complete' OR child.archived = 1 OR (child.is_container = 1 AND coalesce((SELECT status FROM container_status_journal WHERE task = child.id), 'open') <> 'complete'))`;

async function autoSubmitParent(db: D1, room: string, parentId: string | null, noteWorkParent = true) {
  if (!parentId) return;
  const eligible = `room = ? AND id = ? AND status IN ('open', 'in_progress') AND archived = 0
    AND EXISTS (SELECT 1 FROM rooms WHERE id = tasks.room AND status = 'active')
    AND EXISTS (SELECT 1 FROM tasks child WHERE child.room = tasks.room AND child.parent_id = tasks.id)
    AND NOT EXISTS (SELECT 1 FROM tasks child WHERE child.room = tasks.room AND child.parent_id = tasks.id AND ${incompleteChild})`;
  const childCount = `(SELECT count(*) FROM tasks WHERE room = ? AND parent_id = ?)`;
  await db.batch([
    db.prepare(`UPDATE tasks SET status = 'review', owner = NULL WHERE ${eligible} AND is_container = 1 RETURNING id`).bind(room, parentId),
    db.prepare(`INSERT INTO activity (room, task, actor, kind, message, source, actor_login)
      SELECT ?, ?, 'system', 'task_review', 'Summary: All ' || ${childCount} || ' children complete; validation: child count by status: ' || ${childCount} || ' complete, 0 open', 'api', NULL WHERE changes() > 0`)
      .bind(room, parentId, room, parentId, room, parentId),
    db.prepare(`INSERT INTO activity (room, task, actor, kind, message, source, actor_login)
      SELECT ?, ?, 'system', 'task_auto_review', 'All ' || ${childCount} || ' children complete: ' || (SELECT group_concat(id || ' ' || title, ', ') FROM tasks WHERE room = ? AND parent_id = ?), 'api', NULL WHERE changes() > 0`)
      .bind(room, parentId, room, parentId, room, parentId),
    ...(noteWorkParent ? [db.prepare(`INSERT INTO activity (room, task, actor, kind, message, source, actor_login)
      SELECT ?, ?, 'system', 'task_note', 'All children complete. Submit for review when your own work is done.', 'api', NULL
      WHERE EXISTS (SELECT 1 FROM tasks WHERE ${eligible} AND is_container = 0)`).bind(room, parentId, room, parentId)] : []),
  ]);
}

async function reopenTaskAncestors(db: D1, room: string, childId: string, causeNote: string) {
  const ancestors = `WITH RECURSIVE ancestors(id, parent_id) AS (
    SELECT p.id, p.parent_id FROM tasks t JOIN tasks p ON p.id = t.parent_id AND p.room = t.room WHERE t.room = ? AND t.id = ?
    UNION SELECT p.id, p.parent_id FROM ancestors a JOIN tasks p ON p.id = a.parent_id AND p.room = ?
  ) SELECT id FROM ancestors`;
  const condition = `room = ? AND id IN (${ancestors}) AND status IN ('review', 'complete') AND archived = 0`;
  await db.batch([
    db.prepare(`INSERT INTO activity (room, task, actor, kind, message, source, actor_login)
      SELECT room, id, 'system', 'task_reopened_by_child', ?, 'api', NULL FROM tasks WHERE ${condition}`)
      .bind(`Reopened because child ${childId} ${causeNote}`, room, room, childId, room),
    db.prepare(`UPDATE tasks SET status = CASE WHEN is_container = 1 OR status = 'review' THEN 'in_progress' ELSE 'open' END, owner = NULL WHERE ${condition}`)
      .bind(room, room, childId, room),
  ]);
}

async function autoSubmitAfterRestore(db: D1, room: string, rows: Row[]) {
  if (!rows.length) return;
  for (const restored of [...rows].reverse()) if (restored.is_container) await autoSubmitParent(db, room, restored.id as string, false);
  await autoSubmitParent(db, room, rows[0].parent_id as string | null, false);
}

export async function noteRoomTask(db: D1, githubId: string, login: string, room: string, task: string, message: string) {
  const author = webAuthor(githubId, login);
  return await db.prepare(`INSERT INTO activity (room, task, actor, kind, message, source, actor_login)
    SELECT ?, ?, ?, 'task_note', ?, 'web', ? WHERE ${activeRoom} AND ${accountMember}
    AND EXISTS (SELECT 1 FROM tasks WHERE room = ? AND id = ? AND archived = 0) RETURNING *`)
    .bind(room, task, author.actor, message, login, room, room, githubId, room, task).first();
}

export async function memberRoomBoard(db: D1, githubId: string, roomId: string, project: string | null) {
  const moderator = contentModerator(await memberAccess(db, githubId, roomId)) ? 1 : 0;
  const [room, projects, tasks, tree, tagRows] = await db.batch([
    db.prepare(`SELECT ${memberFields} ${joinedRooms} AND r.id = ?`).bind(githubId, roomId),
    memberProjects(db, githubId, roomId, moderator),
    db.prepare(`SELECT t.id, t.title, t.description, t.status, t.owner, t.project_id, t.archived, t.parent_id, t.is_container,
      ${actorDisplayName("t.owner", "m.name", "claim.actor_login", "claim.source")} AS owner_name
      FROM tasks t
      LEFT JOIN members m ON m.room = t.room AND m.actor = t.owner
      LEFT JOIN activity claim ON claim.id = (SELECT id FROM activity WHERE room = t.room AND task = t.id
        AND actor = t.owner AND kind IN ('task_claimed', 'task_taken_over') ORDER BY id DESC LIMIT 1)
      ${actorAccountJoin("t.owner")}
      WHERE t.room IN (${allowedRoom}) AND t.archived = 0
        AND (? = 1 OR t.project_id IS NULL OR
          EXISTS (SELECT 1 FROM room_projects p WHERE p.id = t.project_id AND p.status = 'active'))
      ORDER BY t.rowid`).bind(githubId, roomId, moderator),
    memberRoomTree(db, githubId, roomId),
    db.prepare(`SELECT task, tag FROM task_tags WHERE room IN (${allowedRoom}) ORDER BY tag`).bind(githubId, roomId),
  ]);
  const details = room.results[0] as MemberRoom | undefined;
  if (!details) return null;
  const rollups = rollupTasks(tree.results as RollupTask[]);
  const tags = new Map<string, string[]>();
  for (const row of tagRows.results as { task: string; tag: string }[]) {
    const values = tags.get(row.task) ?? [];
    values.push(row.tag);
    tags.set(row.task, values);
  }
  const allTasks = (tasks.results as BoardTask[]).map(task => ({ ...task, ...taskRollupFields(rollups.get(task.id)!), tags: tags.get(task.id) ?? [] }));
  return { room: details, projects: projects.results as RoomProject[], allTasks,
    tasks: allTasks.filter(task => project === null || (task.project_id ?? "") === project) };
}

export type MemberRoomBoard = NonNullable<Awaited<ReturnType<typeof memberRoomBoard>>>;

// The archive view lists retired tasks for content moderators only, mirroring
// the memberRoomTask rule that hides archived tasks from other members.
export async function memberRoomArchive(db: D1, githubId: string, roomId: string, query: string) {
  if (!contentModerator(await memberAccess(db, githubId, roomId))) return null;
  const [room, tasks, tree] = await db.batch([
    db.prepare(`SELECT ${memberFields} ${joinedRooms} AND r.id = ?`).bind(githubId, roomId),
    db.prepare(`SELECT t.id, t.title, t.description, t.status, t.owner, t.project_id, t.archived,
      p.name AS project, m.name AS owner_name
      FROM tasks t
      LEFT JOIN room_projects p ON p.id = t.project_id AND p.room = t.room
      LEFT JOIN members m ON m.room = t.room AND m.actor = t.owner
      WHERE t.room IN (${allowedRoom}) AND t.archived = 1
        AND (? IS NULL OR instr(lower(t.title || ' ' || t.description), lower(?)) > 0)
      ORDER BY t.rowid DESC`).bind(githubId, roomId, query || null, query || null),
    memberRoomTree(db, githubId, roomId),
  ]);
  const details = room.results[0] as MemberRoom | undefined;
  if (!details) return null;
  const rollups = rollupTasks(tree.results as RollupTask[]);
  return { room: details, tasks: (tasks.results as (BoardTask & { project: string | null })[]).map(task => ({ ...task, ...taskRollupFields(rollups.get(task.id)!) })) };
}

export type MemberRoomArchive = NonNullable<Awaited<ReturnType<typeof memberRoomArchive>>>;

function eventStatement(db: D1, room: string, author: EventAuthor, kind: string, task: string | null, note: string | null) {
  return db.prepare(`INSERT INTO activity (room, task, actor, kind, message, source, actor_login)
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0 RETURNING *`)
    .bind(room, task, author.actor, kind, note, author.source, author.login);
}

const activeRoom = "EXISTS (SELECT 1 FROM rooms WHERE id = ? AND status = 'active')";
const accountMember = "EXISTS (SELECT 1 FROM room_access WHERE room = ? AND github_id = ? AND role IN ('owner', 'member'))";
const roomContentMod = `EXISTS (SELECT 1 FROM room_access ra WHERE ra.room = ? AND ra.github_id = ?
  AND (ra.role = 'owner' OR (ra.role = 'member' AND (',' || ra.grants || ',') LIKE '%,content,%')))`;
const roomMembersMod = `EXISTS (SELECT 1 FROM room_access ra WHERE ra.room = ? AND ra.github_id = ?
  AND (ra.role = 'owner' OR (ra.role = 'member' AND (',' || ra.grants || ',') LIKE '%,members,%')))`;
const roomSettingsMod = `EXISTS (SELECT 1 FROM room_access ra WHERE ra.room = ? AND ra.github_id = ?
  AND (ra.role = 'owner' OR (ra.role = 'member' AND (',' || ra.grants || ',') LIKE '%,settings,%')))`;
const actorMember = "EXISTS (SELECT 1 FROM members WHERE room = ? AND actor = ?)";
const projectInRoom = "(? IS NULL OR EXISTS (SELECT 1 FROM room_projects WHERE id = ? AND room = ?))";
const webAuthor = (githubId: string, login: string): EventAuthor => ({ actor: accountActor(githubId, "web"), login, source: "web" });

export async function acceptPendingRoomInvitation(db: D1, room: string, accountId: string, login: string) {
  const author = webAuthor(accountId, login);
  const targeted = await pendingTargetedInvite(db, room, accountId);
  if (targeted) {
    const redeemed = await redeemInviteHash(db, targeted.token_hash, { accountId, login }, author);
    if (redeemed) return redeemed.outcome === "joined" ? "joined" : "already_joined";
    await recordInviteFailure(db, targeted.token_hash, accountId);
  }
  // Accept only an invitation belonging to the current account. Public
  // self-join is deliberately outside this path. Promotion and journal
  // attribution share a D1 transaction, so repeated submits are harmless.
  const [promoted, , , access] = await db.batch([
    db.prepare(`UPDATE room_access SET role = 'member', github_login = ?,
      joined_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE room = ? AND github_id = ? AND role = 'invited' AND ${activeRoom} RETURNING room`)
      .bind(login, room, accountId, room),
    eventStatement(db, room, author, "room_joined", null, null),
    db.prepare(`INSERT INTO members (room, actor, name)
      SELECT ?, ?, ? WHERE changes() > 0 AND ${accountMember}
      ON CONFLICT(room, actor) DO NOTHING`).bind(room, author.actor, login, room, accountId),
    db.prepare("SELECT role FROM room_access WHERE room = ? AND github_id = ?").bind(room, accountId),
  ]);
  if (promoted.results[0]) return "joined";
  const role = access.results[0]?.role;
  return role === "owner" || role === "member" ? "already_joined" : "unavailable";
}

export async function createRoomProject(db: D1, room: string, githubId: string, login: string, name: string) {
  const id = crypto.randomUUID();
  const [created] = await db.batch([
    db.prepare(`INSERT INTO room_projects (id, room, name) SELECT ?, ?, ? WHERE ${activeRoom} AND ${roomContentMod}
      ON CONFLICT(room, name) DO NOTHING RETURNING id`).bind(id, room, name, room, room, githubId),
    eventStatement(db, room, webAuthor(githubId, login), "project_created", null, name),
  ]);
  return created.results[0] ? id : null;
}

async function insertTask(db: D1, room: string, title: string, description: string, author: EventAuthor,
  project: string | null = null, githubId?: string, parentId: string | null = null, isContainer = false, id: string = crypto.randomUUID()) {
  const [created] = await db.batch([
    db.prepare(`INSERT INTO tasks (id, room, title, description, project_id, parent_id, is_container)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${activeRoom} AND ${githubId ? accountMember : actorMember} AND ${projectInRoom} RETURNING *`)
      .bind(id, room, title, description, project, parentId, isContainer ? 1 : 0, room, room, githubId ?? author.actor, project, project, room),
    eventStatement(db, room, author, "task_created", id, title),
  ]);
  return created.results[0];
}

export function createBoardTask(db: D1, room: string, githubId: string, login: string, title: string, description: string, project: string | null) {
  return insertTask(db, room, title, description, webAuthor(githubId, login), project, githubId);
}

export async function claimBoardTask(db: D1, room: string, githubId: string, login: string, task: string) {
  const author = webAuthor(githubId, login);
  const [, updated] = await db.batch([
    // Materialize the member row: room owners and access members can act on the
    // board without a prior join, and tasks.owner references members(room, actor).
    db.prepare(`INSERT INTO members (room, actor, name) SELECT ?, ?, ? WHERE ${accountMember}
      AND NOT EXISTS (SELECT 1 FROM members WHERE room = ? AND actor = ?)`).bind(room, author.actor, login, room, githubId, room, author.actor),
    db.prepare(`UPDATE tasks SET owner = ?, status = 'in_progress' WHERE room = ? AND id = ? AND owner IS NULL AND status = 'open'
      AND archived = 0 AND is_container = 0 AND ${activeRoom} AND ${accountMember} RETURNING *`).bind(author.actor, room, task, room, room, githubId),
    // The task trigger records the claim; tag that entry in the same transaction.
    db.prepare(`UPDATE activity SET source = ?, actor_login = ? WHERE changes() > 0 AND id = (
      SELECT id FROM activity WHERE room = ? AND task = ? AND kind = 'task_claimed' ORDER BY id DESC LIMIT 1
    )`).bind("web", login, room, task),
  ]);
  return updated.results[0] ?? null;
}

export async function statusBoardTask(db: D1, room: string, githubId: string, login: string, task: string,
  status: "blocked" | "review", message: string) {
  const author = webAuthor(githubId, login);
  const [updated] = await db.batch([
    db.prepare(`UPDATE tasks SET status = ?, owner = NULL WHERE room = ? AND id = ? AND status = 'in_progress'
      AND owner GLOB ? AND archived = 0 AND is_container = 0 AND ${activeRoom} RETURNING *`).bind(status, room, task, accountActorGlob(githubId), room),
    eventStatement(db, room, author, status === "blocked" ? "task_blocked" : "task_review", task, message),
  ]);
  return updated.results[0] ?? null;
}

export type BoardStatus = "open" | "in_progress" | "review" | "blocked" | "complete";
const boardStatusLabels: Record<BoardStatus, string> = {
  open: "Open", in_progress: "In progress", review: "Review", blocked: "Blocked", complete: "Complete",
};

// Direct status control for the board and task page. Only the room owner or a
// content moderator may set any status; the note is required for review and
// blocked so the room always sees why a submission or blocker exists. The
// in-progress lane claims the task for the actor, mirroring task_claim.
export async function setBoardTaskStatus(db: D1, room: string, githubId: string, login: string, task: string,
  status: BoardStatus, message: string | null) {
  const author = webAuthor(githubId, login);
  const current = await db.prepare(`SELECT status, owner FROM tasks WHERE room = ? AND id = ? AND archived = 0 AND is_container = 0
      AND ${activeRoom} AND ${roomContentMod}`)
    .bind(room, task, room, room, githubId).first<{ status: string; owner: string | null }>();
  if (!current) return null;
  const statements = [
    // Materialize the member row so tasks.owner keeps referencing members.
    db.prepare(`INSERT INTO members (room, actor, name) SELECT ?, ?, ? WHERE ${accountMember}
      AND NOT EXISTS (SELECT 1 FROM members WHERE room = ? AND actor = ?)`)
      .bind(room, author.actor, login, room, githubId, room, author.actor),
    db.prepare(`UPDATE tasks SET status = ?, owner = ? WHERE room = ? AND id = ? AND archived = 0 AND is_container = 0
      AND ${activeRoom} AND ${roomContentMod} RETURNING *`)
      .bind(status, status === "in_progress" ? author.actor : null, room, task, room, room, githubId),
  ];
  // The task_claimed trigger records unclaimed -> in_progress moves; tag its row
  // web instead of writing a second event. Other transitions write their own kind.
  if (status === "in_progress" && current.owner === null) {
    statements.push(db.prepare(`UPDATE activity SET source = ?, actor_login = ? WHERE changes() > 0 AND id = (
      SELECT id FROM activity WHERE room = ? AND task = ? AND kind = 'task_claimed' ORDER BY id DESC LIMIT 1
    )`).bind("web", login, room, task));
  } else {
    const kind = status === "review" ? "task_review"
      : status === "blocked" ? "task_blocked"
      : status === "open" && current.status === "blocked" ? "task_unblocked"
      : status === "open" && current.status === "in_progress" ? "task_released"
      : "task_status_changed";
    const note = kind === "task_status_changed"
      ? `Moved to ${boardStatusLabels[status]}${message ? ` — ${message}` : ""}`
      : message;
    statements.push(eventStatement(db, room, author, kind, task, note));
  }
  const results = await db.batch(statements);
  const updated = results[1].results[0];
  if (updated && status === "complete" && current.status !== "complete") await autoSubmitParent(db, room, updated.parent_id as string | null);
  if (updated && ["review", "complete"].includes(current.status) && status !== current.status && status !== "complete") {
    await reopenTaskAncestors(db, room, task, "reopened");
  }
  return updated ?? null;
}

export async function unblockBoardTask(db: D1, room: string, githubId: string, login: string, task: string, message: string) {
  const author = webAuthor(githubId, login);
  const [updated] = await db.batch([
    db.prepare(`UPDATE tasks SET status = 'open', owner = NULL WHERE room = ? AND id = ? AND status = 'blocked'
      AND owner IS NULL AND archived = 0 AND is_container = 0 AND ${activeRoom} AND ${accountMember} RETURNING *`).bind(room, task, room, room, githubId),
    eventStatement(db, room, author, "task_unblocked", task, message),
  ]);
  return updated.results[0] ?? null;
}

export async function moveBoardTask(db: D1, room: string, githubId: string, login: string, task: string, project: RoomProject | null) {
  const id = project?.id ?? null;
  const [updated] = await db.batch([
    db.prepare(`UPDATE tasks SET project_id = ? WHERE room = ? AND id = ? AND project_id IS NOT ? AND archived = 0
      AND ${activeRoom} AND (${roomContentMod} OR owner GLOB ?) RETURNING id`)
      .bind(id, room, task, id, room, room, githubId, accountActorGlob(githubId)),
    eventStatement(db, room, webAuthor(githubId, login), "task_project_changed", task, project ? `Moved to ${project.name}` : "Moved to Unassigned"),
  ]);
  return Boolean(updated.results[0]);
}

export async function archiveBoardTask(db: D1, room: string, githubId: string, login: string, task: string) {
  // Archiving a parent archives its whole subtree; fail if a descendant
  // is in progress or in review. Walk the tree iteratively.
  const rows = await db.prepare("SELECT id, parent_id, status FROM tasks WHERE room = ?").bind(room).all();
  const byParent = new Map<string, { id: string; status: string }[]>();
  for (const row of rows.results as { id: string; parent_id: string | null; status: string }[]) {
    if (!row.parent_id) continue;
    const list = byParent.get(row.parent_id) ?? [];
    list.push({ id: row.id, status: row.status });
    byParent.set(row.parent_id, list);
  }
  const descendants: string[] = [];
  const stack = [task];
  const seen = new Set([task]);
  while (stack.length) {
    for (const child of byParent.get(stack.pop()!) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      descendants.push(child.id);
      stack.push(child.id);
    }
  }
  const busy = (rows.results as { id: string; status: string }[]).filter(r => descendants.includes(r.id) && ["in_progress", "review"].includes(r.status));
  if (busy.length) return null;
  const ids = [task, ...descendants];
  const updates = ids.map(id => db.prepare(`UPDATE tasks SET archived = 1 WHERE room = ? AND id = ? AND archived = 0 AND ${activeRoom} AND ${roomContentMod} RETURNING *`).bind(room, id, room, room, githubId));
  const results = await db.batch([...updates,
    eventStatement(db, room, webAuthor(githubId, login), "task_archived", task, descendants.length ? `Archived ${descendants.length} descendant(s)` : null),
  ]);
  return results[0].results[0] ?? null;
}

export async function restoreBoardTask(db: D1, room: string, githubId: string, login: string, task: string) {
  const rows = await db.prepare("SELECT id, parent_id FROM tasks WHERE room = ?").bind(room).all();
  const byParent = new Map<string, string[]>();
  for (const row of rows.results as { id: string; parent_id: string | null }[]) {
    if (!row.parent_id) continue;
    const list = byParent.get(row.parent_id) ?? [];
    list.push(row.id);
    byParent.set(row.parent_id, list);
  }
  const descendants: string[] = [];
  const stack = [task];
  const seen = new Set([task]);
  while (stack.length) {
    for (const child of byParent.get(stack.pop()!) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      descendants.push(child);
      stack.push(child);
    }
  }
  const ids = [task, ...descendants];
  const updates = ids.map(id => db.prepare(`UPDATE tasks SET archived = 0 WHERE room = ? AND id = ? AND archived = 1 AND ${activeRoom} AND ${roomContentMod} RETURNING *`).bind(room, id, room, room, githubId));
  const results = await db.batch([...updates,
    eventStatement(db, room, webAuthor(githubId, login), "task_restored", task, descendants.length ? `Restored ${descendants.length} descendant(s)` : null),
  ]);
  if (results[0].results[0]) await autoSubmitAfterRestore(db, room, results.slice(0, updates.length).flatMap(result => result.results));
  return results[0].results[0] ?? null;
}

export async function publicRooms(db: D1, order: "id" | "recent" = "id"): Promise<PublicRoom[]> {
  const ranking = order === "recent"
    ? `ORDER BY (SELECT id FROM activity WHERE room = r.id ORDER BY id DESC LIMIT 1) DESC, r.id LIMIT 10`
    : "ORDER BY r.id LIMIT 100";
  const { results } = await db.prepare(`SELECT coalesce(r.handle, r.id) AS id, r.name, r.public_description AS description FROM rooms r
    WHERE r.visibility = 'public' AND r.status = 'active' ${ranking}`).all();
  return results as PublicRoom[];
}

export async function execute(
  db: D1, method: string, input: unknown, account?: Account,
  findGitHubUser?: (username: string) => Promise<GitHubUser>, source: ActivitySource = "api",
  targetInvitation?: { target: InviteTarget } | { resend: string },
  directInvitationId?: string,
) {
  if (method === "ping") return { backend: "cloudflare-d1", prototype: true };
  const a = validate(method, input);
  const { actor, title, description, message, context, name, goal, status } = a;
  let task = a.task as string;
  const conflict = (message: string) => new LoungeError("conflict", message);
  // room_create mints the ID from --room, so it never resolves by name. Every
  // other operation falls back from the ID or handle to an exact room name,
  // scoped to rooms the caller can reach.
  const room = a.room && method !== "room_create"
    ? (await findRoomHandle(db, a.room))?.id ?? await findRoomName(db, a.room, account?.accountId) ?? a.room
    : a.room;
  const sql = (query: string, ...args: Value[]) => db.prepare(query).bind(...args);
  const all = async (query: string, ...args: Value[]) => (await sql(query, ...args).all()).results;
  const roomRow = () => sql("SELECT * FROM rooms WHERE id = ?", room).first();
  const memberRow = () => sql("SELECT room, actor, name FROM members WHERE room = ? AND actor = ?", room, actor).first();
  const missing = (message: string) => new LoungeError("not_found", message);
  const inviteError = (code: string, message: string, reason: InvitationFailureReason) =>
    new InvitationError(code, message, reason);
  const active = activeRoom;
  const member = actorMember;
  const eventActor = actor ?? account?.actor ?? "demo";
  const eventLogin = account?.login ?? null;
  const author = { actor: eventActor, source, login: eventLogin };
  const eventSql = (kind: string, id: string | null, note: string | null) => eventStatement(db, room, author, kind, id, note);
  const handle = a.handle?.toLowerCase();
  const visibility = a.visibility;
  const publicDescription = a["public-description"];
  const selfJoin = a["self-join"] === undefined ? undefined : a["self-join"] === true ? 1 : 0;

  // Nested tickets (design docs/nested-tickets.md). All tree walking here is
  // iterative, with an explicit stack and a visited set, never recursion.
  type TaskRow = Record<string, any>;
  const taskById = (id: string) => sql("SELECT * FROM tasks WHERE room = ? AND id = ?", room, id).first() as Promise<TaskRow | null>;
  const childrenOf = (parentId: string) => all("SELECT * FROM tasks WHERE room = ? AND parent_id = ? ORDER BY rowid", room, parentId) as Promise<TaskRow[]>;
  async function descendantsOf(rootId: string): Promise<TaskRow[]> {
    const out: TaskRow[] = [];
    const seen = new Set([rootId]);
    const stack = [rootId];
    while (stack.length) {
      const current = stack.pop()!;
      for (const child of await childrenOf(current)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        out.push(child);
        stack.push(child.id);
      }
    }
    return out;
  }
  async function ancestorsOf(row: TaskRow): Promise<TaskRow[]> {
    const out: TaskRow[] = [];
    const seen = new Set<string>();
    let current: TaskRow | null = row;
    while (current?.parent_id) {
      if (seen.has(current.parent_id)) break;
      seen.add(current.parent_id);
      const parent = await taskById(current.parent_id);
      if (!parent) break;
      out.push(parent);
      current = parent;
    }
    return out;
  }
  async function depthOf(row: TaskRow) { return (await ancestorsOf(row)).length; }
  async function pathOf(row: TaskRow) {
    const ancestors = await ancestorsOf(row);
    return [...ancestors.reverse().map(t => t.title as string), row.title as string];
  }
  const roomTree = async () => await all("SELECT id, parent_id, status, archived, is_container FROM tasks WHERE room = ?", room) as RollupTask[];
  const checkAutoSubmit = (parentId: string | null) => autoSubmitParent(db, room, parentId);
  async function validateParent(parentId: string | null | undefined, selfId?: string | null) {
    if (parentId === null || parentId === undefined) return null;
    const parent = await taskById(parentId);
    if (!parent) throw missing(`Parent task ${parentId} was not found in ${room}`);
    if (parent.archived) throw new LoungeError("invalid_request", `Parent task ${parentId} is archived`);
    if (selfId && parent.id === selfId) throw new LoungeError("invalid_request", "A task cannot be its own parent");
    if (selfId) {
      const ancestors = await ancestorsOf(parent);
      if (ancestors.some(t => t.id === selfId)) {
        throw new LoungeError("invalid_request", `Moving task ${selfId} under ${parentId} would create a cycle: ${[parentId, ...ancestors.map(t => t.id)].join(" > ")}`);
      }
    }
    return parent;
  }
  async function tagsFor(taskId: string) {
    return (await all("SELECT tag FROM task_tags WHERE room = ? AND task = ? ORDER BY tag", room, taskId) as { tag: string }[]).map(row => row.tag);
  }
  async function enrichTask(row: TaskRow, knownRollups?: ReturnType<typeof rollupTasks>) {
    const [depth, path, children, rollups, tags] = await Promise.all([
      depthOf(row), pathOf(row), childrenOf(row.id), knownRollups ?? roomTree().then(rollupTasks), tagsFor(row.id),
    ]);
    return { ...row, ...taskRollupFields(rollups.get(row.id)!), tags, parent_id: row.parent_id ?? null, depth, is_container: Boolean(row.is_container), children: children.slice(0, 100).map(c => c.id), path };
  }

  if (method === "room_invitations") {
    if (!account) throw new LoungeError("invalid_request", "Invitations require hosted account sign-in");
    return { invitations: await pendingRoomInvitations(db, account.accountId) };
  }
  if (method === "room_list") {
    if (!account) {
      return { rooms: await all("SELECT id, name, goal, status FROM rooms WHERE status = 'active' OR ? ORDER BY id", a.all === true ? 1 : 0) };
    }
    return { rooms: await all(`SELECT coalesce(r.handle, r.id) AS id, r.name, r.status, r.visibility, r.public_description, r.self_join,
      coalesce(ra.role, CASE WHEN EXISTS (SELECT 1 FROM room_invite_links l WHERE l.room = r.id AND ${liveLink} AND ${targetMatches})
        AND r.status = 'active' THEN 'invited' ELSE 'visitor' END) AS access,
      CASE WHEN ra.role IN ('owner','member') THEN r.goal END AS goal
      FROM rooms r LEFT JOIN room_access ra ON ra.room = r.id AND ra.github_id = ?
      WHERE (r.visibility = 'public' AND r.status = 'active') OR
        (ra.role IN ('owner', 'member', 'invited') AND (r.status = 'active' OR ?)) OR
        (ra.role IS NULL AND r.status = 'active' AND EXISTS (SELECT 1 FROM room_invite_links l WHERE l.room = r.id AND ${liveLink} AND ${targetMatches}))
      ORDER BY r.id`, account.accountId, account.accountId, account.accountId, a.all === true ? 1 : 0, account.accountId, account.accountId) };
  }
  if (method === "room_create") {
    const insert = sql(`INSERT INTO rooms (id, name, goal, product_requirement, expected_output, background, out_of_scope, done_looks_like, context, visibility, public_description, self_join)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM room_aliases WHERE handle = ?)
      ON CONFLICT(id) DO NOTHING RETURNING *`,
      room, name, goal, a["product-requirement"], a["expected-output"], a.background, a["out-of-scope"], a["done-looks-like"],
      context ?? "", visibility ?? "private", publicDescription ?? "",
      visibility === "public" ? (selfJoin ?? 1) : 0, room);
    const statements = [insert];
    if (account) statements.push(sql(`INSERT INTO room_access (room, github_id, role, github_login, joined_at)
      SELECT ?, ?, 'owner', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE changes() > 0`, room, account.accountId, eventLogin));
    statements.push(eventSql("room_created", null, `${visibility ?? "private"} room`));
    const created = (await db.batch(statements))[0].results[0];
    if (!created) throw conflict("Room ID is unavailable");
    return created;
  }
  const currentRoom = await roomRow();
  if (!currentRoom) {
    throw method === "room_invite"
      ? inviteError("not_found", `Room ${a.room} was not found`, "room_not_found")
      : missing(`Room ${a.room} was not found`);
  }
  // Tasks resolve by ID first, then by exact title inside the room; several
  // matching titles stay ambiguous so callers get the candidate IDs.
  const resolveTask = async () => {
    const byId = await sql("SELECT * FROM tasks WHERE room = ? AND id = ?", room, task).first();
    if (byId) return byId;
    const matches = await all("SELECT * FROM tasks WHERE room = ? AND title = ? COLLATE NOCASE", room, task);
    if (matches.length > 1) {
      throw conflict(`Several tasks are titled "${task}" in ${room}; use the task ID: ${matches.map(row => row.id).join(", ")}`);
    }
    return matches[0] ?? null;
  };
  // Projects are unique by name inside a room, so a name only conflicts when
  // one project's name equals another project's ID.
  const resolveProject = async (value: string) => {
    const matches = await all("SELECT id, name, status FROM room_projects WHERE room = ? AND (id = ? OR name = ? COLLATE NOCASE)", room, value, value);
    if (matches.length > 1) {
      throw conflict(`Several projects match "${value}" in ${room}; use the project ID: ${matches.map(row => row.id).join(", ")}`);
    }
    return matches[0] as { id: string; name: string; status: string } | null;
  };
  // Knowledge entries resolve by ID first, then by exact title inside the
  // room under the same visibility scope as the surrounding operation.
  const resolveEntry = async (value: string, scope: string, ...scopeArgs: Value[]) => {
    const byId = await sql(`SELECT id, title FROM room_knowledge WHERE room = ? AND id = ? AND ${scope}`,
      room, value, ...scopeArgs).first() as { id: string; title: string } | null;
    if (byId) return byId;
    const matches = await all(`SELECT id, title FROM room_knowledge WHERE room = ? AND title = ? COLLATE NOCASE AND ${scope}`,
      room, value, ...scopeArgs) as { id: string; title: string }[];
    if (matches.length > 1) {
      throw conflict(`Several knowledge entries are titled "${value}" in ${room}; use the entry ID: ${matches.map(row => row.id).join(", ")}`);
    }
    return matches[0] ?? null;
  };
  const canonicalHandle = currentRoom.handle ?? room;
  let accessRow = account
    ? await sql("SELECT role, grants, mod_rank FROM room_access WHERE room = ? AND github_id = ?", room, account.accountId).first()
    : null;
  let access = account ? accessRow?.role as string | undefined : "owner";
  if (account && (access === undefined || access === "invited") && (method === "room_join" || method === "room_show")) {
    const targeted = await pendingTargetedInvite(db, room, account.accountId);
    if (targeted && method === "room_show") access = "invited";
    if (targeted && method === "room_join") {
      const redeemed = await redeemInviteHash(db, targeted.token_hash, { accountId: account.accountId, login: account.login ?? "" }, author);
      if (redeemed) {
        accessRow = await sql("SELECT role, grants, mod_rank FROM room_access WHERE room = ? AND github_id = ?", room, account.accountId).first();
        access = accessRow?.role as string | undefined;
      } else await recordInviteFailure(db, targeted.token_hash, account.accountId);
    }
  }
  const moderatorGrants = access === "owner" ? "settings,members,content" : (accessRow?.grants as string | null);
  const can = (grant: string) => Boolean(moderatorGrants?.split(",").includes(grant));
  const callerRank = access === "owner" ? 0 : (accessRow?.mod_rank as number | null);
  const forbidden = (note: string) => new LoungeError("forbidden", note);
  const admitted = access === "owner" || access === "member";
  const publiclyListed = currentRoom.visibility === "public" && currentRoom.status === "active";
  const selfJoinable = publiclyListed && currentRoom.self_join === 1 && access !== "banned";
  if (!admitted) {
    if (access !== "invited" && !publiclyListed) {
      throw method === "room_invite"
        ? inviteError("not_found", `Room ${a.room} was not found`, "permission_denied")
        : missing(`Room ${a.room} was not found`);
    }
    if (method === "room_show") {
      const { name, status, visibility, public_description, self_join } = currentRoom;
      return { id: canonicalHandle, name, status, visibility, public_description, self_join, access: access ?? "visitor" };
    }
    if (method !== "room_join" || (access !== "invited" && !selfJoinable)) {
      throw method === "room_invite"
        ? inviteError("membership_required", "You need a room invitation and must join before accessing its work", "permission_denied")
        : new LoungeError("membership_required", "You need a room invitation and must join before accessing its work");
    }
  }
  const localGitHubUser = (username: string) => sql(`SELECT github_id, github_login, role, grants, mod_rank
    FROM room_access WHERE room = ? AND github_login = ? COLLATE NOCASE AND github_id NOT GLOB 'google:*'`, room, username).first();
  const userById = (id: string) =>
    sql("SELECT github_id, github_login, role, grants, mod_rank FROM room_access WHERE room = ? AND github_id = ?", room, id).first();
  const canonicalInviteAccount = async (id: string) => String((await sql(
    "SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = ?", id).first())?.account_id ?? id);
  const recordDirectSender = (accountId: string) => sql(`UPDATE room_direct_invites SET sent_by_account = ?, sent_by_login = ?,
    sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE changes() > 0 AND room = ? AND status = 'pending'
    AND coalesce((SELECT account_id FROM account_identities WHERE provider = 'github' AND subject = target_account_id), target_account_id) = ?`,
    account?.accountId ?? null, account?.login ?? null, room, accountId);
  // Invitations resolve GitHub accounts only, so a Google member's display
  // login can never shadow the GitHub username of the same text.
  // Moderation may target any hosted account: a GitHub username, a local
  // display login, or an account/actor reference like github:850541,
  // google:SUBJECT, or google:SUBJECT:agent, as shown in the member list.
  const resolveModerationTarget = async (value: string) => {
    const reference = /^(github|google):([^:\s]+)(?::\S+)?$/.exec(value);
    if (reference) {
      return userById(reference[1] === "github" ? reference[2] : `${reference[1]}:${reference[2]}`);
    }
    const matches = await all("SELECT github_id, github_login, role, grants, mod_rank FROM room_access WHERE room = ? AND github_login = ? COLLATE NOCASE", room, value);
    if (matches.length > 1) {
      throw conflict(`Several members match "${value}" in ${room}; use the account ID: ${matches.map(row => row.github_id).join(", ")}`);
    }
    return matches[0] ?? (findGitHubUser ? await userById((await findGitHubUser(value)).id) : null);
  };
  // The brief lives in the room's brief columns on current main (PR 32);
  // older rooms carry it as `Label: value` sections in the context.
  // Read both, columns last so they win when both are present. Inviting a
  // colleague by username and creating an invitation link share this gate.
  const missingBrief = () => {
    const briefSections = [
      ["Product requirement", currentRoom.product_requirement],
      ["Expected output", currentRoom.expected_output],
      ["Background", currentRoom.background],
      ["Out of scope", currentRoom.out_of_scope],
      ["Done looks like", currentRoom.done_looks_like],
    ].filter(([, value]) => typeof value === "string" && (value as string).trim())
      .map(([label, value]) => `${label}: ${value}`);
    const briefContext = [((currentRoom.context as string | null) ?? ""), ...briefSections].join("\n");
    return missingBriefAnswers(currentRoom.goal as string, briefContext);
  };
  if (method === "room_invite") {
    if (!account || !findGitHubUser) {
      throw inviteError("invalid_request", "Invitations require hosted account sign-in", "invalid_request");
    }
    if (!can("members")) {
      throw inviteError("forbidden", "Inviting requires the members permission", "permission_denied");
    }
    if (currentRoom.status !== "active") {
      throw inviteError("conflict", `Room ${room} is closed`, "room_closed");
    }
    const missingAnswers = missingBrief();
    if (missingAnswers.length) {
      throw inviteError("invalid_request",
        `Complete the room brief before inviting colleagues. Missing: ${missingAnswers.join(", ")}. ` +
        `Ask one targeted question at a time for each missing answer, read the whole brief back, ` +
        `and wait for explicit confirmation before inviting anyone.`, "invalid_request");
    }
    const known = await localGitHubUser(a.github);
    const invitee = known
      ? { id: known.github_id as string, login: (known.github_login as string | null) ?? a.github, role: known.role as string | undefined }
      : await findGitHubUser(a.github);
    const canonical = await canonicalInviteAccount(invitee.id);
    const existing = await userById(canonical);
    const existingRole = existing?.role ?? invitee.role;
    if (existingRole === "banned") {
      throw inviteError("conflict", `@${invitee.login} is banned from ${room}. Unban the account first`, "account_banned");
    }
    if (existingRole === "owner" || existingRole === "member") {
      return { room, github: invitee.login, access: existingRole };
    }
    if (await pendingTargetedInvite(db, room, canonical)) {
      throw conflict("This account already has a pending invitation.");
    }
    await db.batch([
      sql(`INSERT INTO room_access (room, github_id, role, github_login) SELECT ?, ?, 'invited', ? WHERE ${active} AND ${roomMembersMod}
        AND NOT EXISTS (SELECT 1 FROM room_invite_links l WHERE l.room = ? AND ${liveLink} AND ${targetMatches})
        ON CONFLICT(room, github_id) DO NOTHING`, room, canonical, invitee.login, room, room, account.accountId, room, canonical, canonical),
      recordDirectSender(canonical),
      eventSql("room_invited", null, `Invited @${invitee.login}`),
    ]);
    const invited = await sql("SELECT role FROM room_access WHERE room = ? AND github_id = ?", room, canonical).first();
    if (!invited) {
      if (await pendingTargetedInvite(db, room, canonical)) throw conflict("This account already has a pending invitation.");
      throw inviteError("conflict", `Room ${room} is closed`, "room_closed");
    }
    if (invited.role !== "invited") {
      throw inviteError("internal_error", "Lounge could not confirm the invitation", "unexpected_internal");
    }
    return { room, github: invitee.login, access: invited.role as string };
  }
  if (method === "room_invite_resend" || method === "room_invite_revoke") {
    if (!account) {
      throw inviteError("invalid_request", "Invitations require hosted account sign-in", "invalid_request");
    }
    if (!can("members")) {
      throw inviteError("forbidden", "Inviting requires the members permission", "permission_denied");
    }
    if (currentRoom.status !== "active") {
      throw inviteError("conflict", `Room ${room} is closed`, "room_closed");
    }
    const direct = directInvitationId ? await sql("SELECT target_account_id, target_login FROM room_direct_invites WHERE id = ? AND room = ? AND status = 'pending'",
      directInvitationId, room).first() : null;
    if (directInvitationId && !direct?.target_account_id) throw conflict("This invitation is no longer pending.");
    const local = direct ? null : await localGitHubUser(a.github);
    const subject = direct?.target_account_id ?? local?.github_id ?? (findGitHubUser ? (await findGitHubUser(a.github)).id : null);
    const canonical = subject ? await canonicalInviteAccount(String(subject)) : null;
    const target = canonical ? await userById(canonical) ?? await userById(String(subject)) : null;
    const login = String(direct?.target_login ?? local?.github_login ?? target?.github_login ?? a.github);
    if (target?.role === "banned") {
      throw inviteError("conflict", `@${login} is banned from ${room}. Unban the account first`, "account_banned");
    }
    if (target?.role === "owner" || target?.role === "member") {
      if (method === "room_invite_resend") return { room, github: login, access: target.role };
      throw conflict(`@${login} is already a member of ${room}`);
    }
    if (target?.role !== "invited" || !canonical) throw missing(`@${a.github} is not invited to ${room}`);
    const recipientRows = `WHERE room = ? AND role = 'invited' AND (github_id = ? OR github_id IN (
      SELECT subject FROM account_identities WHERE provider = 'github' AND account_id = ?)) AND ${active} AND ${roomMembersMod}
      AND (? IS NULL OR EXISTS (SELECT 1 FROM room_direct_invites WHERE id = ? AND room = ? AND status = 'pending'))`;
    const recipientArgs = [room, canonical, canonical, room, room, account.accountId, directInvitationId ?? null, directInvitationId ?? null, room];
    if (method === "room_invite_resend") {
      const [resent] = await db.batch([
        sql(`UPDATE room_access SET github_login = github_login ${recipientRows} RETURNING github_id`, ...recipientArgs),
        recordDirectSender(canonical),
        eventSql("room_invited", null, `Invited @${login}`),
      ]);
      if (!resent.results[0]) throw conflict("Room access changed. Refresh and try again.");
      return { room, github: login, access: "invited", resent: true };
    }
    const [revoked] = await db.batch([
      sql(`DELETE FROM room_access ${recipientRows} RETURNING github_id`, ...recipientArgs),
      eventSql("room_invite_revoked", null, `Revoked invitation for @${login}`),
    ]);
    if (!revoked.results[0]) throw conflict("Room access changed. Refresh and try again.");
    return { room, github: login, access: "revoked" };
  }
  if (["room_invite_link_create", "room_invite_link_list", "room_invite_link_revoke"].includes(method)) {
    if (!account) throw new LoungeError("invalid_request", "Invitation links require hosted account sign-in");
    if (!can("members")) throw forbidden("Inviting requires the members permission");
    if (currentRoom.status !== "active") throw conflict(`Room ${room} is closed`);
    if (method === "room_invite_link_create") {
      const missingAnswers = missingBrief();
      if (missingAnswers.length) {
        throw new LoungeError("invalid_request",
          `Complete the room brief before inviting colleagues. Missing: ${missingAnswers.join(", ")}. ` +
          `Ask one targeted question at a time for each missing answer, read the whole brief back, ` +
          `and wait for explicit confirmation before inviting anyone.`);
      }
      const id = crypto.randomUUID();
      const token = generateInviteLinkToken();
      const createdAt = epochSeconds();
      const expiresAt = createdAt + inviteLinkLifetime;
      if (targetInvitation && "resend" in targetInvitation) {
        const existing = await sql(`SELECT ${targetIsSet} AS targeted FROM room_invite_links l WHERE l.id = ? AND l.room = ?`,
          targetInvitation.resend, room).first();
        if (!existing) throw missing("Invitation link was not found in this room.");
        const tokenHash = await (existing.targeted ? targetedTokenHash(token) : hash(token));
        const [resent] = await db.batch([
          sql(`UPDATE room_invite_links AS l SET token_hash = ?, created_by = ?, created_at = ?, expires_at = ?, last_failure_at = NULL, last_failure_reason = NULL
            WHERE id = ? AND room = ? AND ${liveLink} AND ${active} AND ${roomMembersMod} RETURNING id`,
            tokenHash, account.accountId, createdAt, expiresAt, targetInvitation.resend, room, room, room, account.accountId),
          eventSql("room_invite_link_created", null, "Resent an invitation link; previous link replaced"),
        ]);
        if (!resent.results[0]) throw conflict("This invitation is no longer pending. Create a new invitation if it expired.");
        return { room, invitation: targetInvitation.resend, path: `/invite/${token}`, expires_at: epochIso(expiresAt), targeted: Boolean(existing.targeted) };
      }
      const tokenHash = await (targetInvitation && "target" in targetInvitation ? targetedTokenHash(token) : hash(token));
      if (targetInvitation && "target" in targetInvitation) {
        const target = targetInvitation.target;
        const recipient = target.accountId ?? (await sql("SELECT account_id FROM account_email_keys WHERE email_key = ?", target.emailKey).first())?.account_id;
        const existing = recipient ? await userById(String(recipient)) : null;
        if (existing?.role === "owner" || existing?.role === "member") throw conflict("This account is already a room member.");
        if (existing?.role === "invited") throw conflict("This account already has a pending invitation.");
        if (existing?.role === "banned") throw conflict("This account cannot be invited until it is unbanned.");
        const [created] = await db.batch([
          sql(`WITH recipient AS (SELECT account_id FROM account_email_keys WHERE email_key = ?
              UNION SELECT id FROM accounts WHERE id = ?)
            INSERT INTO room_invite_links (id, room, token_hash, created_by, created_at, expires_at, target_email_key, target_account_id, target_label)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${active} AND ${roomMembersMod}
            AND NOT EXISTS (SELECT 1 FROM room_access WHERE room = ? AND github_id IN (SELECT account_id FROM recipient))
            AND NOT EXISTS (SELECT 1 FROM room_invite_links l WHERE l.room = ? AND ${liveLink} AND (
              l.target_email_key = ? OR l.target_account_id = ? OR l.target_account_id IN (SELECT account_id FROM recipient)
              OR l.target_email_key IN (SELECT email_key FROM account_email_keys WHERE account_id IN (SELECT account_id FROM recipient))))
            RETURNING id`, target.emailKey, target.accountId, id, room, tokenHash, account.accountId, createdAt, expiresAt,
            target.emailKey, target.accountId, target.label, room, room, account.accountId, room, room, target.emailKey, target.accountId),
          eventSql("room_invite_link_created", null, "Created a targeted invitation"),
        ]);
        if (!created.results[0]) throw conflict("This account already has room access or a pending invitation. Refresh and try again.");
        return { room, invitation: id, path: `/invite/${token}`, expires_at: epochIso(expiresAt) };
      }
      const [created] = await db.batch([
        sql(`INSERT INTO room_invite_links (id, room, token_hash, created_by, created_at, expires_at)
          SELECT ?, ?, ?, ?, ?, ? WHERE ${active} RETURNING id`,
          id, room, tokenHash, account.accountId, createdAt, expiresAt, room),
        // The journal records that a link exists and when it dies; never the token.
        eventSql("room_invite_link_created", null,
          `Created a one-time invitation link, expiring ${epochIso(expiresAt).slice(0, 10)}`),
      ]);
      if (!created.results[0]) throw conflict(`Room ${room} is closed`);
      // The raw token appears only here: callers get it once, and nothing
      // persisted or journaled contains it or its URL.
      return { room, invitation: id, path: `/invite/${token}`, expires_at: epochIso(expiresAt) };
    }
    if (method === "room_invite_link_list") {
      return { room, links: await roomInviteLinks(db, room) };
    }
    const link = await sql(`SELECT id, redeemed_at, revoked_at, expires_at FROM room_invite_links WHERE id = ? AND room = ?`,
      a.invitation, room).first() as { id: string; redeemed_at: number | null; revoked_at: number | null; expires_at: number } | null;
    if (!link) throw missing(`Invitation link ${a.invitation} was not found in ${room}`);
    if (link.revoked_at !== null) throw conflict("The invitation link is already revoked");
    if (link.redeemed_at !== null) throw conflict("The invitation link has already been used");
    if (link.expires_at <= epochSeconds()) throw conflict("The invitation link has already expired");
    const [revokedLink] = await db.batch([
      sql(`UPDATE room_invite_links SET revoked_at = ?, revoked_by = ? WHERE id = ? AND room = ?
        AND revoked_at IS NULL AND redeemed_at IS NULL AND expires_at > unixepoch() AND ${active} AND ${roomMembersMod} RETURNING id`,
        epochSeconds(), account.accountId, a.invitation, room, room, room, account.accountId),
      eventSql("room_invite_link_revoked", null, "Revoked a one-time invitation link"),
    ]);
    if (!revokedLink.results[0]) throw conflict("Room access changed. Refresh and try again.");
    return { room, invitation: a.invitation, status: "revoked" };
  }
  if (["room_mod_grant", "room_mod_revoke", "room_member_remove", "room_unban"].includes(method)) {
    if (currentRoom.status !== "active") throw conflict(`Room ${room} is closed`);
    if (!moderatorGrants) throw forbidden("Moderator permissions are required");
    if (!can("members")) throw forbidden("The members permission is required");
    const target = await resolveModerationTarget(a.github);
    const login = (target?.github_login as string | null) ?? a.github;
    switch (method) {
      case "room_mod_grant": {
        if (target?.role !== "member") {
          if (target?.role === "owner") throw forbidden("The room owner already holds every permission");
          throw missing(`@${a.github} is not a member of ${room}`);
        }
        const requested = String(a.grants).split(",");
        if (requested.some(grant => !moderatorGrants!.split(",").includes(grant))) {
          throw forbidden("Moderators can only grant permissions they hold");
        }
        if (target.grants) {
          if (callerRank === null || target.mod_rank === null || callerRank >= target.mod_rank) {
            throw forbidden("Moderators can only change moderators below them");
          }
          const [updated] = await db.batch([
            sql(`UPDATE room_access SET grants = ?, granted_by = ? WHERE room = ? AND github_id = ? AND role = 'member' AND ${active}
              RETURNING github_login, grants, mod_rank`, a.grants, account?.accountId ?? null, room, target.github_id, room),
            eventSql("room_mod_granted", null, `Granted @${login} ${a.grants}`),
          ]);
          return updated.results[0];
        }
        const [granted] = await db.batch([
          sql(`UPDATE room_access SET grants = ?, mod_rank = (SELECT COALESCE(MAX(mod_rank), 0) + 1 FROM room_access WHERE room = ?), granted_by = ?
            WHERE room = ? AND github_id = ? AND role = 'member' AND grants IS NULL AND ${active} RETURNING github_login, grants, mod_rank`,
            a.grants, room, account?.accountId ?? null, room, target.github_id, room),
          eventSql("room_mod_granted", null, `Granted @${login} ${a.grants}`),
        ]);
        return granted.results[0];
      }
      case "room_mod_revoke": {
        if (target?.role === "owner") throw forbidden("The room owner cannot be demoted");
        if (!target?.grants) throw missing(`@${a.github} is not a moderator of ${room}`);
        if (callerRank === null || target.mod_rank === null || callerRank >= target.mod_rank) {
          throw forbidden("Moderators can only change moderators below them");
        }
        await db.batch([
          sql(`UPDATE room_access SET grants = NULL, mod_rank = NULL, granted_by = NULL
            WHERE room = ? AND github_id = ? AND ${active}`, room, target.github_id, room),
          eventSql("room_mod_revoked", null, `Removed @${login} from moderators`),
        ]);
        return { room, github: a.github, access: "member" };
      }
      case "room_member_remove": {
        if (!account) throw forbidden("Member removal requires hosted account sign-in");
        if (target?.role !== "member") {
          if (target?.role === "owner") throw forbidden("The room owner cannot be removed");
          throw missing(`@${a.github} is not a member of ${room}`);
        }
        if (target.grants) throw new LoungeError("conflict", `Demote @${login} from moderator first`);
        const banned = a.ban === true;
        const targetActors = accountActorGlob(String(target.github_id));
        const removable = `WHERE room = ? AND github_id = ? AND role = 'member' AND grants IS NULL
          AND ${active} AND ${roomMembersMod} RETURNING github_id`;
        const [removed] = await db.batch([
          sql(banned ? `UPDATE room_access SET role = 'banned' ${removable}` : `DELETE FROM room_access ${removable}`,
            room, target.github_id, room, room, account.accountId),
          eventSql(banned ? "room_member_banned" : "room_member_removed", null,
            banned ? `Removed and banned @${login}` : `Removed @${login}`),
          // Write one journal entry per released claim, then clear the owners in the same batch.
          sql(`INSERT INTO activity (room, task, actor, kind, message, source, actor_login)
            SELECT room, id, ?, 'task_released', ?, ?, ? FROM tasks WHERE room = ? AND owner GLOB ? AND changes() > 0`,
            eventActor, `Released after @${login} lost room access`, source, eventLogin, room, targetActors),
          sql(`UPDATE tasks SET owner = NULL, status = CASE WHEN status = 'blocked' THEN 'blocked' ELSE 'open' END
            WHERE room = ? AND owner GLOB ? AND changes() > 0`, room, targetActors),
          sql(`DELETE FROM members WHERE room = ? AND actor GLOB ? AND NOT ${accountMember}`,
            room, targetActors, room, target.github_id),
        ]);
        if (!removed.results[0]) throw conflict("Room access changed. Refresh and try again.");
        return { room, github: a.github, banned };
      }
      case "room_unban": {
        if (target?.role !== "banned") throw missing(`@${a.github} is not banned from ${room}`);
        const [unbanned] = await db.batch([
          sql(`UPDATE room_access SET role = 'invited', joined_at = NULL, grants = NULL, mod_rank = NULL, granted_by = NULL
            WHERE room = ? AND github_id = ? AND role = 'banned' AND ${active} RETURNING github_login`, room, target.github_id, room),
          recordDirectSender(String(target.github_id)),
          eventSql("room_member_unbanned", null, `Unbanned @${login}`),
        ]);
        if (!unbanned.results[0]) throw conflict(`Room ${room} is closed`);
        return { room, github: a.github, access: "invited" };
      }
    }
  }
  const currentTask = task ? await resolveTask() : null;
  if (currentTask) task = currentTask.id as string;
  if (task && !currentTask) throw missing(`Task ${a.task} was not found in ${room}`);
  switch (method) {
    case "room_show": {
      const [members, recent] = await db.batch([
        sql("SELECT actor, name FROM members WHERE room = ? ORDER BY actor", room),
        sql("SELECT * FROM (SELECT * FROM activity WHERE room = ? ORDER BY id DESC LIMIT 20) ORDER BY id", room),
      ]);
      return { ...currentRoom, id: canonicalHandle, members: members.results, recent_activity: recent.results };
    }
    case "room_journal":
      return { entries: await all("SELECT * FROM activity WHERE room = ? ORDER BY id", room) };
    case "task_list": {
      if (a.archived === true && !can("content")) throw forbidden("The content permission is required to list archived tasks");
      const projectFilter = a.project ? (await resolveProject(a.project))?.id ?? a.project : null;
      const tree = await roomTree();
      const rollups = rollupTasks(tree);
      const matching = JSON.stringify(tree.filter(row => !a.status || rollups.get(row.id)?.effectiveStatus === a.status).map(row => row.id));
      const includeArchived = a.archived === true || (a.archived === undefined && can("content"));
      const rows = await all(`SELECT * FROM tasks WHERE room = ? AND (? = 1 OR archived = 0)
        AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) AND (? IS NULL OR owner = ?) AND (? IS NULL OR project_id = ?)
        AND (? IS NULL OR instr(lower(title || ' ' || description), lower(?)) > 0)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM task_tags tt WHERE tt.room = tasks.room AND tt.task = tasks.id AND tt.tag = ?))
        ORDER BY rowid LIMIT ? OFFSET ?`, room, includeArchived ? 1 : 0, matching, matching,
        a.owner ?? null, a.owner ?? null, projectFilter, projectFilter, a.query ?? null, a.query ?? null, a.tag ?? null, a.tag ?? null,
        // Hierarchy filtering happens after the complete filtered candidate set;
        // never truncate candidates before applying offset/limit.
        a.parent !== undefined ? -1 : Number(a.limit ?? 100), a.parent !== undefined ? 0 : Number(a.offset ?? 0)) as TaskRow[];
      // Depth for every row, computed iteratively from a single parent map.
      const parentMap = new Map(tree.map(r => [r.id, r.parent_id ?? null]));
      const depthFor = (id: string) => {
        let depth = 0;
        const seen = new Set<string>();
        let current: string | null = parentMap.get(id) ?? null;
        while (current && !seen.has(current)) {
          seen.add(current);
          depth += 1;
          current = parentMap.get(current) ?? null;
        }
        return depth;
      };
      const enriched = await Promise.all(rows.map(async row => ({ ...row, ...taskRollupFields(rollups.get(row.id)!), tags: await tagsFor(row.id), parent_id: row.parent_id ?? null, is_container: Boolean(row.is_container), depth: depthFor(row.id) })));
      if (a.parent !== undefined) {
        const maxDepth = Number(a.depth ?? 3);
        if (a.parent === "root") {
          const offset = Number(a.offset ?? 0);
          const limit = Number(a.limit ?? 100);
          return { tasks: enriched.filter(row => row.parent_id === null).slice(offset, offset + limit) };
        }
        const parentRow = await taskById(a.parent);
        if (!parentRow) throw missing(`Parent task ${a.parent} was not found in ${room}`);
        const relativeDepth = (row: TaskRow) => {
          // Steps from the row up to the requested parent, or null if not a descendant.
          let steps = 0;
          const seen = new Set<string>();
          let currentId: string | null = row.parent_id ?? null;
          while (currentId && !seen.has(currentId)) {
            seen.add(currentId);
            steps += 1;
            if (currentId === parentRow.id) return steps;
            currentId = parentMap.get(currentId) ?? null;
          }
          return null;
        };
        const subtree = enriched
          .map(row => ({ row, rel: relativeDepth(row) }))
          .filter(({ rel }) => rel !== null && rel <= maxDepth)
          .map(({ row, rel }) => ({ ...row, depth: rel }));
        return { tasks: subtree.slice(Number(a.offset ?? 0), Number(a.offset ?? 0) + Number(a.limit ?? 100)) };
      }
      if (a.query) {
        // A matching ticket is returned with its path from the root, and its
        // ancestors are shown too, each with the path to the match.
        const withPath = await Promise.all(enriched.map(async row => ({ ...row, path: await pathOf(row) })));
        const seen = new Set(withPath.map(r => r.id));
        const extra: TaskRow[] = [];
        for (const row of withPath) {
          let pid: string | null = row.parent_id;
          const visited = new Set<string>();
          while (pid && !visited.has(pid)) {
            visited.add(pid);
            if (!seen.has(pid)) {
              const prow = await taskById(pid);
              if (!prow) break;
              seen.add(pid);
              if ((includeArchived || !prow.archived) && (!a.status || rollups.get(prow.id)?.effectiveStatus === a.status)) {
                extra.push(await enrichTask(prow, rollups));
              }
            }
            pid = parentMap.get(pid) ?? null;
          }
        }
        return { tasks: [...withPath, ...extra] };
      }
      return { tasks: enriched };
    }
    case "task_show": {
      if (currentTask?.archived && !can("content")) throw missing(`Task ${task} was not found in ${room}`);
      return { ...(await enrichTask(currentTask as TaskRow)), room_context: { goal: currentRoom.goal, context: currentRoom.context },
        activity: await all("SELECT * FROM activity WHERE task = ? ORDER BY id", task) };
    }
    case "knowledge_search":
    case "knowledge_read":
    case "knowledge_save":
    case "knowledge_delete": {
      if (!account && !(await memberRow())) {
        throw new LoungeError("membership_required", "Join the room before accessing its knowledge");
      }
      const scope = account ? accountMember : actorMember;
      const identity = account?.accountId ?? actor;
      if (method === "knowledge_search") {
        const terms = knowledgeTerms(a.query ?? "");
        const matches = await all(knowledgeSearch(terms, scope), room, room, identity, ...terms);
        return { entries: matches.slice(0, knowledgePageSize), more: matches.length > knowledgePageSize };
      }
      if (method === "knowledge_read") {
        const resolved = await resolveEntry(a.entry, scope, room, identity);
        if (!resolved) throw missing("Knowledge entry not found in this room");
        return await sql(`SELECT ${knowledgeFields} FROM room_knowledge WHERE room = ? AND id = ? AND ${scope}`,
          room, resolved.id, room, identity).first();
      }
      if (method === "knowledge_delete") {
        if (!can("settings")) throw forbidden("Removing room knowledge requires the settings permission");
        if (currentRoom.status === "closed") throw conflict(`Room ${a.room} is closed`);
        const writeScope = account ? roomSettingsMod : actorMember;
        const existing = await resolveEntry(a.entry, writeScope, room, identity);
        if (!existing) throw missing("Knowledge entry not found in this room");
        const [removed] = await db.batch([
          sql(`DELETE FROM room_knowledge WHERE room = ? AND id = ? AND ${active} AND ${writeScope} RETURNING id`,
            room, existing.id, room, room, identity),
          eventSql("knowledge_deleted", null, `Removed knowledge entry ${existing.title}`),
        ]);
        if (!removed.results[0]) throw conflict("Knowledge entry is unavailable or the room changed. Refresh and try again.");
        return { room, entry: existing.id, deleted: true };
      }
      if (!can("settings")) throw forbidden("Editing room knowledge requires the settings permission");
      if (currentRoom.status === "closed") throw conflict(`Room ${a.room} is closed`);
      const writeScope = account ? roomSettingsMod : actorMember;
      const resolvedEntry = a.entry ? await resolveEntry(a.entry, writeScope, room, identity) : null;
      const id = resolvedEntry?.id ?? a.entry ?? crypto.randomUUID();
      const keywords = a.keywords?.trim() ?? "";
      const values = [title.trim(), keywords, a.body, normalizeKnowledgeText(`${title} ${keywords} ${a.body}`), eventActor, new Date().toISOString()];
      const write = a.entry
        ? sql(`UPDATE room_knowledge SET title = ?, keywords = ?, body = ?, search_text = ?, updated_by = ?, updated_at = ?
             WHERE room = ? AND id = ? AND ${active} AND ${writeScope} RETURNING ${knowledgeFields}`,
          ...values, room, id, room, room, identity)
        : sql(`INSERT INTO room_knowledge (id, room, title, keywords, body, search_text, updated_by, updated_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${active} AND ${writeScope} RETURNING ${knowledgeFields}`,
          id, room, ...values, room, room, identity);
      const [saved] = await db.batch([write, eventSql("knowledge_saved", null, title.trim())]);
      if (!saved.results[0]) throw conflict("Knowledge entry is unavailable or the room changed. Refresh and try again.");
      return saved.results[0];
    }
    case "room_update": {
      if (!can("settings")) throw forbidden("Updating the room requires the settings permission");
      if (handle && (!account || access !== "owner")) throw forbidden("Only the room owner can change its handle");
      const brief = { productRequirement: a["product-requirement"], expectedOutput: a["expected-output"],
        background: a.background, outOfScope: a["out-of-scope"], doneLooksLike: a["done-looks-like"] };
      if ([name, handle, goal, context, status, visibility, publicDescription, selfJoin,
          brief.productRequirement, brief.expectedOutput, brief.background, brief.outOfScope, brief.doneLooksLike].every(value => value === undefined)) {
        throw new LoungeError("invalid_request", "Supply a room field to update");
      }
      const changes = [name !== undefined ? "name" : null, goal !== undefined ? "goal" : null,
        brief.productRequirement !== undefined ? "product requirement" : null,
        brief.expectedOutput !== undefined ? "expected output" : null,
        brief.background !== undefined || brief.outOfScope !== undefined || brief.doneLooksLike !== undefined ? "brief" : null,
        context !== undefined ? "working context" : null, status ? `status to ${status === "active" ? "open" : status}` : null,
        visibility ? `visibility to ${visibility}` : null, publicDescription !== undefined ? "public description" : null,
        selfJoin !== undefined ? `self-join to ${selfJoin ? "open" : "off"}` : null,
        handle && handle !== canonicalHandle ? `handle to ${handle}` : null];
      if (changes.every(change => change === null)) return { ...currentRoom, id: canonicalHandle };
      const canSetStatus = `(? IS NOT 'closed' OR NOT EXISTS (SELECT 1 FROM tasks WHERE room = rooms.id AND owner IS NOT NULL))`;
      const owner = `EXISTS (SELECT 1 FROM room_access WHERE room = rooms.id AND github_id = ? AND role = 'owner')`;
      const rename = handle && handle !== canonicalHandle;
      const statements = [];
      if (rename) statements.push(sql(`INSERT INTO room_aliases (handle, room)
        SELECT ?, id FROM rooms WHERE id = ? AND ${owner} AND ${canSetStatus}
        AND NOT EXISTS (SELECT 1 FROM rooms reserved WHERE reserved.id = ? AND reserved.id <> rooms.id)
        ON CONFLICT(handle) DO NOTHING`, handle, room, account!.accountId, status ?? null, handle));
      statements.push(sql(`UPDATE rooms SET name = coalesce(?, name), goal = coalesce(?, goal),
        product_requirement = coalesce(?, product_requirement), expected_output = coalesce(?, expected_output),
        background = coalesce(?, background), out_of_scope = coalesce(?, out_of_scope),
        done_looks_like = coalesce(?, done_looks_like),
        context = coalesce(?, context), status = coalesce(?, status),
        visibility = coalesce(?, visibility), public_description = coalesce(?, public_description),
        self_join = coalesce(?, self_join), handle = coalesce(?, handle)
        WHERE id = ? AND ${canSetStatus} ${rename ? `AND ${owner}
          AND EXISTS (SELECT 1 FROM room_aliases WHERE handle = ? AND room = rooms.id)` : ""} RETURNING *`,
        name ?? null, goal ?? null, brief.productRequirement ?? null, brief.expectedOutput ?? null,
        brief.background ?? null, brief.outOfScope ?? null, brief.doneLooksLike ?? null,
        context ?? null, status ?? null, visibility ?? null,
        publicDescription ?? null, selfJoin ?? null, rename ? handle : null, room, status ?? null,
        ...(rename ? [account!.accountId, handle] : []),
      ), eventSql("room_updated", null, `Changed ${changes.filter(Boolean).join(", ")}.`));
      const updated = (await db.batch(statements)).at(-2)?.results[0];
      if (!updated) {
        const reserved = rename ? await findRoomHandle(db, handle) : null;
        if (reserved && reserved.id !== room) throw conflict("Room handle is unavailable");
        throw conflict("Release or complete all claimed tasks before closing the room");
      }
      return { ...updated, id: updated.handle ?? room };
    }
  }

  const closed = () => conflict(`Room ${room} is closed`);
  const membershipRequired = () => new LoungeError("membership_required", `Join room ${room} as ${actor} first`);
  async function rejected(message: string): Promise<never> {
    if ((await roomRow())?.status === "closed") throw closed();
    if (!(await memberRow())) throw membershipRequired();
    throw conflict(message);
  }
  if (currentRoom.status === "closed") throw closed();
  if (method === "room_join") {
    const defaultName = actor.split(":").at(-1) || actor;
    const canJoin = account ? `${active} AND ${accountMember}` : active;
    const joinArgs = account ? [room, room, account.accountId] : [room];
    const statements = [
      sql(`INSERT INTO members (room, actor, name) SELECT ?, ?, ? WHERE ${canJoin}
        ON CONFLICT(room, actor) DO NOTHING`, room, actor, name ?? defaultName, ...joinArgs),
      eventSql("room_joined", null, null),
      sql(`UPDATE members SET name = ? WHERE room = ? AND actor = ? AND ? IS NOT NULL AND ${canJoin}`,
        name ?? null, room, actor, name ?? null, ...joinArgs),
      sql(`SELECT * FROM members WHERE room = ? AND actor = ? AND ${canJoin}`, room, actor, ...joinArgs),
    ];
    if (account && access === "invited") {
      statements.unshift(sql(`UPDATE room_access SET role = 'member', joined_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE room = ? AND github_id = ? AND role = 'invited' AND ${active}`, room, account.accountId, room));
    }
    if (account && accessRow === null && selfJoinable) {
      statements.unshift(sql(`INSERT INTO room_access (room, github_id, role, github_login, joined_at)
        SELECT ?, ?, 'member', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE EXISTS (SELECT 1 FROM rooms WHERE id = ? AND status = 'active' AND visibility = 'public' AND self_join = 1)
        ON CONFLICT(room, github_id) DO NOTHING`, room, account.accountId, account.login ?? null, room));
    }
    if (account?.login) statements.unshift(sql(`UPDATE room_access SET github_login = ?
      WHERE room = ? AND github_id = ? AND github_login IS NOT ?`, account.login, room, account.accountId, account.login));
    const joined = (await db.batch(statements)).at(-1)!;
    if (!joined.results[0]) {
      if ((await roomRow())?.status === "closed") throw closed();
      throw membershipRequired();
    }
    // First join returns the brief immediately, so a new joiner sees the
    // goal, requirement, expected output, background, scope, done, their
    // own role, and tasks they can claim without a second call. The goal
    // and context stay member-only: they are only returned here, after
    // joining, never before it. The brief fields are parsed from the
    // room context, where they are written as `Label: value` sections.
    const member = joined.results[0] as Row;
    const grants = access === "owner" ? "settings,members,content" : (moderatorGrants ?? null);
    const role = access === "owner" ? "owner" : (grants ? "moderator" : "contributor");
    const openTasks = await all("SELECT id, title FROM tasks WHERE room = ? AND status = 'open' AND archived = 0 AND is_container = 0 ORDER BY rowid LIMIT 20", room);
    const context = currentRoom.context ?? "";
    return { ...member, brief: { ...parseBrief(currentRoom.goal, context), context, role, grants, openTasks } };
  }
  if (["task_archive", "task_restore", "task_delete", "task_move",
      "project_create", "project_archive", "project_restore", "project_delete"].includes(method)) {
    const content = can("content");
    if (method.startsWith("project_")) {
      if (!content) throw forbidden("The content permission is required");
      switch (method) {
        case "project_create": {
          const id = crypto.randomUUID();
          const [created] = await db.batch([
            sql(`INSERT INTO room_projects (id, room, name) SELECT ?, ?, ? WHERE ${active}
              ON CONFLICT(room, name) DO NOTHING RETURNING id`, id, room, name, room),
            eventSql("project_created", null, name),
          ]);
          if (!created.results[0]) throw conflict(`A project named ${name} already exists in ${room}`);
          return { room, project: id, name };
        }
        case "project_archive": {
          const row = await resolveProject(a.project);
          if (!row) throw missing(`Project ${a.project} was not found in ${room}`);
          if (row.status !== "active") throw conflict("The project is already archived");
          await db.batch([
            sql(`UPDATE room_projects SET status = 'archived' WHERE room = ? AND id = ? AND status = 'active' AND ${active}`, room, row.id, room),
            eventSql("project_archived", null, row.name),
          ]);
          return { room, project: row.id, status: "archived" };
        }
        case "project_restore": {
          const row = await resolveProject(a.project);
          if (!row) throw missing(`Project ${a.project} was not found in ${room}`);
          if (row.status !== "archived") throw conflict("The project is not archived");
          await db.batch([
            sql(`UPDATE room_projects SET status = 'active' WHERE room = ? AND id = ? AND status = 'archived' AND ${active}`, room, row.id, room),
            eventSql("project_restored", null, row.name),
          ]);
          return { room, project: row.id, status: "active" };
        }
        case "project_delete": {
          const row = await resolveProject(a.project);
          if (!row) throw missing(`Project ${a.project} was not found in ${room}`);
          if (row.status !== "archived") throw conflict("Archive the project before deleting it");
          if (await sql("SELECT id FROM tasks WHERE project_id = ? LIMIT 1", row.id).first()) {
            throw conflict("Move or remove the project's tasks first");
          }
          await db.batch([
            sql(`DELETE FROM room_projects WHERE room = ? AND id = ? AND status = 'archived' AND ${active}`, room, row.id, room),
            eventSql("project_deleted", null, row.name),
          ]);
          return { room, project: row.id, deleted: true };
        }
      }
    }
    const ownedByActor = currentTask?.owner === actor ||
      Boolean(account && typeof currentTask?.owner === "string" && currentTask.owner.startsWith(accountActorPrefix(account.accountId) + ":"));
    switch (method) {
      case "task_archive": {
        if (!content && !ownedByActor) throw forbidden("Archiving requires owning the task or the content permission");
        if (currentTask?.archived) throw conflict("The task is already archived");
        const descendants = await descendantsOf(task);
        const busy = descendants.filter(d => ["in_progress", "review"].includes(d.status as string));
        if (busy.length) {
          throw new LoungeError("invalid_request", `Cannot archive ${task}: ${busy.length} descendant(s) in progress or review: ${busy.map(d => `${d.id} ${d.title}`).join(", ")}`);
        }
        const ids = [task, ...descendants.map(d => d.id)];
        const updates = ids.map(id => sql(`UPDATE tasks SET archived = 1 WHERE room = ? AND id = ? AND archived = 0 AND ${active} RETURNING *`, room, id, room));
        const results = await db.batch([...updates, eventSql("task_archived", task, descendants.length ? `Archived ${descendants.length} descendant(s)` : null)]);
        const archived = results[0].results[0] as TaskRow | undefined;
        return archived ? await enrichTask(archived) : conflict("The task is already archived");
      }
      case "task_restore": {
        if (!content) throw forbidden("The content permission is required");
        if (!currentTask?.archived) throw conflict("The task is not archived");
        const descendants = await descendantsOf(task);
        const ids = [task, ...descendants.map(d => d.id)];
        const updates = ids.map(id => sql(`UPDATE tasks SET archived = 0 WHERE room = ? AND id = ? AND archived = 1 AND ${active} RETURNING *`, room, id, room));
        const results = await db.batch([...updates, eventSql("task_restored", task, descendants.length ? `Restored ${descendants.length} descendant(s)` : null)]);
        const restored = results[0].results[0] as TaskRow | undefined;
        if (restored) await autoSubmitAfterRestore(db, room, results.slice(0, updates.length).flatMap(result => result.results));
        return restored ? await enrichTask(restored) : conflict("The task is not archived");
      }
      case "task_delete": {
        if (!content) throw forbidden("The content permission is required");
        const kids = await childrenOf(task);
        if (kids.length) {
          throw new LoungeError("invalid_request", `Cannot delete ${task}: it has ${kids.length} child(ren): ${kids.map(k => `${k.id} ${k.title}`).join(", ")}. Delete or move the children first.`);
        }
        const oldParent = (currentTask as TaskRow)?.parent_id ?? null;
        const [, removed] = await db.batch([
          sql(`UPDATE activity SET task = NULL WHERE room = ? AND task = ?`, room, task),
          sql(`DELETE FROM tasks WHERE room = ? AND id = ? AND ${active} RETURNING id`, room, task, room),
          eventSql("task_deleted", null, `Removed task ${currentTask?.title ?? task}`),
        ]);
        if (!removed.results[0]) throw missing(`Task ${task} was not found in ${room}`);
        if (oldParent) await checkAutoSubmit(oldParent);
        return { room, task, deleted: true };
      }
      case "task_move": {
        if (!content && !ownedByActor) throw forbidden("Moving requires owning the task or the content permission");
        if (currentTask?.archived) throw conflict("The task is archived");
        const hasProject = Object.hasOwn(a, "project");
        const hasParent = Object.hasOwn(a, "parent");
        // Legacy call with neither argument unassigns the project, as before;
        // a parent-only move leaves the project unchanged. Projects resolve
        // by ID or exact name inside the room.
        const requestedProject = hasProject ? (a.project ?? null) : (!hasParent ? null : (currentTask as TaskRow)?.project_id ?? null);
        const projectRow = requestedProject !== null ? await resolveProject(requestedProject) : null;
        if (requestedProject !== null && projectRow?.status !== "active") {
          throw missing(`Project ${requestedProject} was not found in ${room}`);
        }
        const project = projectRow?.id ?? null;
        // Parent: omitted leaves it unchanged; null, "null" or "root" moves to the root.
        const rawParent = hasParent ? a.parent : undefined;
        const newParentId = rawParent === undefined ? ((currentTask as TaskRow)?.parent_id ?? null)
          : (rawParent === null || rawParent === "null" || rawParent === "root" ? null : rawParent as string);
        const oldParentId = (currentTask as TaskRow)?.parent_id ?? null;
        if (hasParent && newParentId !== oldParentId) {
          await validateParent(newParentId, task);
        }
        const setProject = hasProject || !hasParent;
        const [updated] = await db.batch([
          sql(`UPDATE tasks SET ${setProject ? "project_id = ?, " : ""}parent_id = ? WHERE room = ? AND id = ? AND archived = 0 AND ${active} RETURNING *`,
            ...(setProject ? [project] : []), newParentId, room, task, room),
          ...(hasParent && newParentId !== oldParentId ? [eventSql("task_parent_changed", task, `Parent changed from ${oldParentId ?? "root"} to ${newParentId ?? "root"}`)] : []),
          ...(setProject && project !== ((currentTask as TaskRow)?.project_id ?? null) ? [eventSql("task_project_changed", task, projectRow ? `Moved to ${projectRow.name}` : "Moved to Unassigned")] : []),
        ]);
        const moved = updated.results[0] as TaskRow | undefined;
        if (!moved) throw conflict("The task is already in that project");
        if (oldParentId && oldParentId !== newParentId) await checkAutoSubmit(oldParentId);
        if (hasParent && newParentId !== oldParentId) {
          // Moving a child under a complete or in-review parent reopens that
          // parent and every ancestor, as adding a child does.
          await reopenTaskAncestors(db, room, task, "gained a child");
          if (newParentId) await autoSubmitParent(db, room, newParentId, false);
        }
        return { ...(await enrichTask(moved)), room, task, project: moved.project_id ?? null };
      }
    }
  }

  if (!(await memberRow())) throw membershipRequired();

  switch (method) {
    case "task_update": {
      const isContainer = (a as Record<string, unknown>)["is-container"];
      const requestedTags = a.tags === undefined ? undefined : normalizeTaskTags(a.tags, true);
      const existingTags = await tagsFor(task);
      if (isContainer !== undefined) {
        // Changing container/work is only allowed while open and unowned.
        if (currentTask?.status !== "open" || currentTask?.owner) {
          throw new LoungeError("invalid_request", "is-container can only change while a task is open and unowned");
        }
        const [updated] = await db.batch([
          sql(`UPDATE tasks SET title = coalesce(?, title), description = coalesce(?, description), is_container = ?
            WHERE room = ? AND id = ? AND archived = 0 AND status = 'open' AND owner IS NULL AND ${active} AND ${member} RETURNING *`,
            title ?? null, description ?? null, isContainer === true ? 1 : 0, room, task, room, room, actor),
          eventSql("task_updated", task, `Container flag changed to ${isContainer === true ? "container" : "work ticket"}`),
        ]);
        const row = updated.results[0] as TaskRow | undefined;
        if (!row) return rejected("Task cannot be edited in its current state or by this participant");
        if (requestedTags !== undefined && JSON.stringify(existingTags) !== JSON.stringify(requestedTags)) {
          await db.batch([
            sql("DELETE FROM task_tags WHERE room = ? AND task = ?", room, task),
            ...requestedTags.map(tag => sql("INSERT INTO task_tags (room, task, tag) VALUES (?, ?, ?)", room, task, tag)),
            eventSql("task_tags_changed", task, requestedTags.join(", ")),
          ]);
        }
        if (isContainer === true) await autoSubmitParent(db, room, task, false);
        return await enrichTask(await taskById(task) ?? row);
      }
      const editable = await sql(`SELECT 1 FROM tasks
        WHERE room = ? AND id = ? AND archived = 0 AND status IN ('open', 'in_progress') AND
        (? = 1 OR (status = 'in_progress' AND owner = ?) OR (status = 'open' AND owner IS NULL AND
          EXISTS (SELECT 1 FROM activity a WHERE a.room = tasks.room AND a.task = tasks.id AND a.kind = 'task_created' AND a.actor = ?)))
        AND ${active} AND ${member}`, room, task, can("content") ? 1 : 0, actor, actor, room, room, actor).first();
      if (!editable) return rejected("Task cannot be edited in its current state or by this participant");
      if (requestedTags !== undefined && isContainer === undefined && title === undefined && description === undefined && JSON.stringify(existingTags) === JSON.stringify(requestedTags)) {
        return await enrichTask(currentTask as TaskRow);
      }
      let row = currentTask as TaskRow;
      if (title !== undefined || description !== undefined) {
        const [updated] = await db.batch([
          sql(`UPDATE tasks SET title = coalesce(?, title), description = coalesce(?, description)
            WHERE room = ? AND id = ? AND archived = 0 AND status IN ('open', 'in_progress') AND
            (? = 1 OR (status = 'in_progress' AND owner = ?) OR (status = 'open' AND owner IS NULL AND
              EXISTS (SELECT 1 FROM activity a WHERE a.room = tasks.room AND a.task = tasks.id AND a.kind = 'task_created' AND a.actor = ?)))
            AND ${active} AND ${member} RETURNING *`, title ?? null, description ?? null, room, task, can("content") ? 1 : 0, actor, actor, room, room, actor),
          eventSql("task_updated", task, "Task content updated"),
        ]);
        row = updated.results[0] as TaskRow;
        if (!row) return rejected("Task cannot be edited in its current state or by this participant");
      }
      if (requestedTags !== undefined && JSON.stringify(existingTags) !== JSON.stringify(requestedTags)) {
        await db.batch([
          sql("DELETE FROM task_tags WHERE room = ? AND task = ?", room, task),
          ...requestedTags.map(tag => sql("INSERT INTO task_tags (room, task, tag) VALUES (?, ?, ?)", room, task, tag)),
          eventSql("task_tags_changed", task, requestedTags.join(", ")),
        ]);
      }
      return await enrichTask(row);
    }
    case "task_review": {
      const submission = Number(a.submission);
      if (!Number.isSafeInteger(submission) || submission < 1) throw new LoungeError("invalid_request", "Supply a submission activity ID");
      if (a.decision === "approve" || currentTask?.is_container) {
        // A child may have become open or archived after submission (for
        // example archived while the parent waited in review). Approval is
        // what marks the parent complete, so re-check here, not only at
        // submission: a parent with a non-complete child cannot be approved.
        const blockers = await childrenOf(task);
        const rollups = rollupTasks(await roomTree());
        const blocking = blockers.filter(k => rollups.get(k.id)?.effectiveStatus !== "complete" || k.archived);
        if (blocking.length) {
          throw new LoungeError("invalid_request", `Parent ${task} has ${blocking.length} open or archived child(ren): ${blocking.map(k => `${k.id} ${k.title}`).join(", ")}`);
        }
      }
      const [updated] = await db.batch([
        sql(`UPDATE tasks SET status = ?, owner = NULL WHERE room = ? AND id = ? AND status = 'review' AND archived = 0
          AND EXISTS (SELECT 1 FROM activity s WHERE s.id = ? AND s.room = tasks.room AND s.task = tasks.id AND s.kind = 'task_review' AND s.actor <> ?)
          AND NOT EXISTS (SELECT 1 FROM activity newer WHERE newer.room = tasks.room AND newer.task = tasks.id AND newer.kind = 'task_review' AND newer.id > ?)
          AND (? = 'changes' AND is_container = 0 OR NOT EXISTS (SELECT 1 FROM tasks child WHERE child.room = tasks.room AND child.parent_id = tasks.id AND ${incompleteChild}))
          AND ${active} AND ${member} RETURNING *`, a.decision === "approve" ? "complete" : "open", room, task, submission, actor, submission, a.decision, room, room, actor),
        eventSql(a.decision === "approve" ? "task_complete" : "task_changes_requested", task, message),
      ]);
      const reviewed = updated.results[0] as TaskRow | undefined;
      if (!reviewed) return rejected("Submission changed or you submitted it; another participant must review the current submission");
      if (a.decision === "approve") {
        // The child just became complete: check its parent for auto-submit.
        await checkAutoSubmit((currentTask as TaskRow)?.parent_id ?? null);
      } else {
        // Changes requested: the child leaves review for open; reopen any
        // parent that was submitted on the strength of this child.
        await reopenTaskAncestors(db, room, task, "reopened");
      }
      return await enrichTask(reviewed);
    }
    case "room_leave": {
      const [, logged] = await db.batch([
        sql(`DELETE FROM members WHERE room = ? AND actor = ? AND ${active}
          AND NOT EXISTS (SELECT 1 FROM tasks WHERE room = ? AND owner = ?)`, room, actor, room, room, actor),
        eventSql("room_left", null, null),
      ]);
      return logged.results[0] ?? rejected("Release or complete your claimed tasks before leaving");
    }
    case "room_log":
    case "task_log": {
      const createdAt = new Date().toISOString();
      const entry = await sql(`INSERT INTO activity (room, task, actor, kind, message, source, actor_login)
        SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${active} AND ${member} RETURNING *`,
        room, task ?? null, actor, task ? "task_note" : "room_note", message, source, eventLogin, room, room, actor).first();
      if (entry && method === "task_log" && currentTask?.owner === actor) {
        await sql("UPDATE tasks SET last_activity_at = ? WHERE room = ? AND id = ? AND owner = ?", createdAt, room, task, actor).all();
      }
      return entry ?? rejected("Room changed before the log could be written");
    }
    case "room_brief_check": {
      // A first-join check, not a test and not a blocker: the joiner writes the
      // brief in their own words, the entry goes in the journal, and an owner
      // or moderator compares it with the room goal and working context.
      const answers = { goal: a.goal ?? "", requirement: a.requirement ?? "", output: a.output ?? "", role: a.role ?? "" };
      const note = ["Goal", "Requirement", "Expected output", "My role"]
        .map((label, index) => `${label}: ${Object.values(answers)[index]}`).join("\n");
      const entry = await sql(`INSERT INTO activity (room, task, actor, kind, message, source, actor_login)
        SELECT ?, NULL, ?, 'brief_check', ?, ?, ? WHERE ${active} AND ${member} RETURNING *`,
        room, actor, note, source, eventLogin, room, room, actor).first();
      if (!entry) return rejected("Room changed before the brief check could be recorded");
      const access = account ? await sql("SELECT role, grants FROM room_access WHERE room = ? AND github_id = ?",
        room, account.accountId).first() as { role: string; grants: string | null } | null : null;
      return { ...entry, answers, needs_review: true,
        room_goal: currentRoom.goal, room_context: currentRoom.context,
        role: access?.grants ? "moderator" : access?.role ?? "member", grants: access?.grants ?? null };
    }
    case "task_create": {
      const parentId = (a.parent as string | null | undefined) ?? null;
      const isContainer = (a as Record<string, unknown>)["is-container"] === true;
      let parent: TaskRow | null = null;
      let project: string | null = null;
      const id = crypto.randomUUID();
      if (parentId) {
        parent = await validateParent(parentId, null);
        project = parent?.project_id ?? null;
      }
      const created = await insertTask(db, room, title, description ?? "", author, project, undefined, parentId, isContainer, id)
        ?? rejected("Room changed before the task could be created");
      const createdTags = a.tags === undefined ? [] : normalizeTaskTags(a.tags, false);
      if (createdTags.length) await db.batch(createdTags.map(tag => sql("INSERT INTO task_tags (room, task, tag) VALUES (?, ?, ?)", room, id, tag)));
      if (parent) {
        await reopenTaskAncestors(db, room, id, "was added");
      }
      return await enrichTask(created as TaskRow);
    }
    case "task_claim": {
      if (currentTask?.is_container) throw new LoungeError("invalid_request", "Container status comes from its children. Claim an individual child instead.");
      const claimedAt = new Date().toISOString();
      const [updated] = await db.batch([sql(`UPDATE tasks SET owner = ?, status = 'in_progress'
        , claimed_at = ?, last_activity_at = ? WHERE room = ? AND id = ? AND owner IS NULL AND status = 'open' AND archived = 0 AND is_container = 0
        AND ${active} AND ${member} RETURNING *`, actor, claimedAt, claimedAt, room, task, room, room, actor),
        // The existing trigger records the claim. Tag that entry in the same transaction.
        sql(`UPDATE activity SET source = ?, actor_login = ? WHERE changes() > 0 AND id = (
          SELECT id FROM activity WHERE room = ? AND task = ? AND kind = 'task_claimed' ORDER BY id DESC LIMIT 1
        )`, source, eventLogin, room, task),
      ]);
      if (!updated.results[0]) return rejected("Task is already claimed or complete");
      return { ...(await enrichTask(updated.results[0] as TaskRow)), room_context: { goal: currentRoom.goal, context: currentRoom.context } };
    }
    case "task_takeover": {
      if (currentTask?.is_container) throw new LoungeError("invalid_request", "Container status comes from its children. Claim an individual child instead.");
      if (!message?.trim()) throw new LoungeError("invalid_request", "Taking over a stale task requires a handoff note with the current branch, worktree, PR state, and takeover plan");
      const owner = currentTask?.owner as string | null | undefined;
      if (!owner) return rejected("Task is not currently claimed");
      if (owner === actor) return rejected("A task must be taken over by another participant");
      const staleAt = (currentTask?.last_activity_at ?? currentTask?.claimed_at) as string | null | undefined;
      if (!staleAt || Date.now() - Date.parse(staleAt) < staleClaimTimeoutMs) return rejected("Task claim is still active");
      const claimedAt = new Date().toISOString();
      const [updated] = await db.batch([
        sql(`UPDATE tasks SET owner = ?, status = 'in_progress', claimed_at = ?, last_activity_at = ?
          WHERE room = ? AND id = ? AND owner = ? AND status = 'in_progress' AND archived = 0 AND ${active} AND ${member} RETURNING *`,
          actor, claimedAt, claimedAt, room, task, owner, room, room, actor),
        eventSql("task_taken_over", task, message),
      ]);
      return updated.results[0] ? await enrichTask(updated.results[0] as TaskRow) : rejected("Task claim changed; retry after reloading");
    }
    case "task_unblock": {
      if (currentTask?.is_container) throw new LoungeError("invalid_request", "Container status comes from its children. Change an individual child instead.");
      const [updated] = await db.batch([
        sql(`UPDATE tasks SET status = 'open', owner = NULL WHERE room = ? AND id = ? AND status = 'blocked'
          AND owner IS NULL AND archived = 0 AND ${active} AND ${member} RETURNING *`, room, task, room, room, actor),
        eventSql("task_unblocked", task, message),
      ]);
      return updated.results[0] ? await enrichTask(updated.results[0] as TaskRow) : rejected("Only an unarchived blocked task can be unblocked");
    }
    case "task_release":
    case "task_status": {
      const release = method === "task_release";
      if (!release && currentTask?.is_container) throw new LoungeError("invalid_request", "Container status comes from its children. Change an individual child instead.");
      // Reopening a complete ticket: only a content moderator, and only
      // from complete back to open. This is the trigger for the reopen
      // cascade in section 9 of the nested-tickets design.
      const reopening = !release && status === "open" && currentTask?.status === "complete";
      if (reopening) {
        if (!can("content")) throw forbidden("Reopening a complete task requires the content permission");
        const [updated] = await db.batch([
          sql(`UPDATE tasks SET status = 'open', owner = NULL WHERE room = ? AND id = ? AND status = 'complete' AND archived = 0 AND ${active} RETURNING *`, room, task, room),
          eventSql("task_reopened", task, message ?? "Reopened"),
        ]);
        const reopened = updated.results[0] as TaskRow | undefined;
        if (!reopened) return rejected("Only a complete task can be reopened");
        await reopenTaskAncestors(db, room, task, "reopened");
        return await enrichTask(reopened);
      }
      if (!release && !await db.prepare(`SELECT id FROM tasks WHERE room = ? AND id = ? AND owner = ? AND ${active}`).bind(room, task, actor, room).first()) {
        return rejected("You must own the task");
      }
      if (!release && status === "blocked" && !message?.trim()) throw new LoungeError("invalid_request", "Blocking requires a reason and next action");
      if (!release && status === "review" && !message?.trim()) throw new LoungeError("invalid_request", "Submitting for review requires a summary and validation evidence");
      if (!release && status === "complete") throw new LoungeError("forbidden", "Another participant must review the submission");
      const activityAt = new Date().toISOString();
      if (!release && status === "open") throw new LoungeError("invalid_request", "Only a complete task can be reopened, with the content permission");
      if (!release && status === "review" && currentTask) {
        const blockers = await childrenOf(task);
      const rollups = rollupTasks(await roomTree());
      const blocking = blockers.filter(k => rollups.get(k.id)?.effectiveStatus !== "complete" || k.archived);
        if (blocking.length) {
          throw new LoungeError("invalid_request", `Parent ${task} has ${blocking.length} open or archived child(ren): ${blocking.map(k => `${k.id} ${k.title}`).join(", ")}`);
        }
      }
      const [updated] = await db.batch([
        sql(`UPDATE tasks SET status = CASE WHEN ? THEN CASE WHEN status = 'blocked' THEN 'blocked' ELSE 'open' END ELSE ? END,
          owner = CASE WHEN ? OR ? IN ('review', 'blocked', 'complete') THEN NULL ELSE owner END,
          last_activity_at = CASE WHEN ? OR ? IN ('review', 'blocked', 'complete') THEN NULL ELSE ? END
          WHERE room = ? AND id = ? AND owner = ? AND archived = 0 AND ${active} RETURNING *`,
          Number(release), status ?? null, Number(release), status ?? null, Number(release), status ?? null, activityAt, room, task, actor, room),
        eventSql(release ? "task_released" : `task_${status}`, task, message ?? null),
      ]);
      return updated.results[0] ? await enrichTask(updated.results[0] as TaskRow) : rejected("You must own the task");
    }
    default:
      throw new LoungeError("invalid_request", "Unknown operation");
  }
}
