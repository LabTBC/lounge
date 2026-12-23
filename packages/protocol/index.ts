import { knowledgeTerms } from "./knowledge";

export * from "./brief";

export class LoungeError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

const text = (description: string) => ({ type: "string", description });
const flag = (description: string) => ({ type: "boolean", description });
const room = text("Room ID, handle, or name");
const roomHandle = text("New unique hosted room handle, using letters, numbers, underscores, or hyphens");
const task = text("Task ID or exact title");
const project = text("Project ID or exact name");
const actor = text("Participant ID");
const name = text("Display name");
const agentName = text("Agent name shown to the room, like claude or pi");
const message = text("Journal or task update");
const goal = text("Shared outcome the room is working toward");
const productRequirement = text("What the room must produce or change");
const expectedOutput = text("The concrete deliverable that counts as done");
const background = text("Background for the work; enter none if there is none");
const outOfScope = text("What this room will not do; enter none if there is none");
const doneLooksLike = text("What done looks like; enter none if there is none");
const context = text("Shared references, constraints, and ways of working for room participants");
const publicDescription = text("Public description visible without joining");
const title = text("Task title");
const description = text("Task outcome, scope, relevant context, and how to verify completion");
const tags = text("Comma-separated task tags; each tag is lowercase letters, digits, or hyphens");

export function normalizeTaskTags(value: unknown, allowEmpty = true): string[] {
  if (typeof value !== "string") throw new LoungeError("invalid_request", "Invalid --tags");
  if (!value.trim()) {
    if (!allowEmpty) throw new LoungeError("invalid_request", "Use at least one task tag");
    return [];
  }
  const labels = value.split(",").map(token => token.trim().toLowerCase());
  if (labels.some(label => !/^[a-z0-9][a-z0-9-]{0,31}$/.test(label))) {
    throw new LoungeError("invalid_request", "Each tag must match ^[a-z0-9][a-z0-9-]{0,31}$");
  }
  const unique = [...new Set(labels)].sort();
  if (unique.length > 20) throw new LoungeError("invalid_request", "Use at most 20 distinct task tags");
  return unique;
}
const entry = text("Knowledge entry ID or exact title");
const status = (values: string[]) => ({ type: "string", enum: values });

function operation(summary: string, properties: Record<string, object> = {}, optional: string[] = []) {
  return {
    summary,
    schema: {
      type: "object",
      properties,
      required: Object.keys(properties).filter(key => !optional.includes(key)),
      additionalProperties: false,
    },
  };
}

export const operations = {
  room_list: operation("List active rooms", { all: { type: "boolean", description: "Include closed rooms" } }, ["all"]),
  room_invitations: operation("List pending room invitations for your signed-in hosted account without accepting them"),
  room_show: operation("Read a room, its participants, and recent activity", { room }),
  room_create: operation("Create a room around a shared goal and working context", { room, name, goal, "product-requirement": productRequirement, "expected-output": expectedOutput, background, "out-of-scope": outOfScope, "done-looks-like": doneLooksLike, context, visibility: status(["private", "public"]), "public-description": publicDescription, "self-join": flag("Let signed-in accounts join a public room without an invitation") }, ["context", "visibility", "public-description", "self-join"]),
  room_update: operation("Update room information or close or reopen it", { room, name, handle: roomHandle, goal, "product-requirement": productRequirement, "expected-output": expectedOutput, background, "out-of-scope": outOfScope, "done-looks-like": doneLooksLike, context, status: status(["active", "closed"]), visibility: status(["private", "public"]), "public-description": publicDescription, "self-join": flag("Let signed-in accounts join a public room without an invitation") }, ["name", "handle", "goal", "product-requirement", "expected-output", "background", "out-of-scope", "done-looks-like", "context", "status", "visibility", "public-description", "self-join"]),
  room_invite: operation("Invite a GitHub account to a hosted room", { room, github: text("GitHub username") }),
  room_invite_resend: operation("Resend a pending room invitation to a GitHub account", { room, github: text("GitHub username") }),
  room_invite_revoke: operation("Revoke a pending room invitation so it cannot be accepted", { room, github: text("GitHub username") }),
  room_invite_link_create: operation("Create a one-time invitation link that the first eligible Google or GitHub account redeems to join the room. The raw link is returned once and never stored.", { room }),
  room_invite_link_list: operation("List the room's one-time invitation links by opaque management ID with their status. The result never includes the link secret.", { room }),
  room_invite_link_revoke: operation("Revoke a one-time invitation link by its management ID so it cannot be redeemed", { room, invitation: text("Invitation link management ID returned by room_invite_link_create") }),
  room_join: operation("Join a room when the user asks. Use the returned brief to explain the room goal, the user’s role, and one useful next step", { room, actor, name: agentName }, ["name"]),
  room_leave: operation("Leave a room", { room, actor }),
  room_brief_check: operation("Record a new joiner's own-words account of the room brief, without showing the brief in the check. The owner or a moderator compares the record in the journal with the room goal and working context.",
    { room, actor, goal: text("In your own words, the room goal"), requirement: text("In your own words, the product requirement"), output: text("In your own words, the expected output"), role: text("In your own words, your role in the room") }),
  room_log: operation("Append an entry to the room journal", { room, actor, message }),
  room_journal: operation("Read the room journal", { room }),
  room_mod_grant: operation("Grant room moderator permissions to a member",
    { room, github: text("GitHub username, or the member's account ID like github:850541 or google:subject"), grants: text("Comma-separated subset of settings, members, content") }),
  room_mod_revoke: operation("Remove a moderator's permissions, keeping room membership", { room, github: text("GitHub username or account ID of the moderator") }),
  room_member_remove: operation("Remove a member from the room, optionally banning them",
    { room, github: text("GitHub username or account ID of the member"), ban: flag("Prevent rejoining until unbanned") }, ["ban"]),
  room_unban: operation("Allow a banned account to be invited again", { room, github: text("GitHub username or account ID of the banned account") }),
  task_list: operation("List tasks; optional filters and bounded pagination use limit and offset", { room, query: text("Search title or description"), tag: text("Exact task tag"), status: status(["open", "in_progress", "review", "blocked", "complete"]), project, owner: text("Participant ID"), archived: flag("Include archived tasks where permitted"), parent: text("Parent ticket ID, or root for root tickets only"), depth: text("Maximum depth below parent for a subtree, 0–100, default 3"), limit: text("Maximum results, 1–100"), offset: text("Number of results to skip, 0–10000") }, ["query", "tag", "status", "project", "owner", "archived", "parent", "depth", "limit", "offset"]),
  task_update: operation("Edit an unarchived task's title, description, or tags without changing its state", { room, task, actor, title, description, tags, "is-container": flag("Container ticket with no work of its own; only while open and unowned") }, ["title", "description", "tags", "is-container"]),
  task_show: operation("Read a task, its history, and the shared room goal and context", { room, task }),
  task_create: operation("Create a task", { room, actor, title, description, tags, parent: text("Parent ticket ID; omit for a root ticket"), "is-container": flag("Container ticket with no work of its own; its finish condition is all children complete") }, ["description", "tags", "parent", "is-container"]),
  task_claim: operation("Claim an available task and get the shared room goal and context", { room, task, actor }),
  task_takeover: operation("Take over a stale task claim with a required handoff note", { room, task, actor, message }),
  task_unblock: operation("Resolve a blocked task and return it to Open without claiming it", { room, task, actor, message }),
  task_release: operation("Release a task, optionally recording a handoff", { room, task, actor, message }, ["message"]),
  task_status: operation("Change an owned task's state. Submit to Review with a summary and validation evidence.", { room, task, actor, status: status(["open", "in_progress", "blocked", "review", "complete"]), message }, ["message"]),
  task_review: operation("Review another participant's current submission. Supply the submission activity ID returned by task_show.", { room, task, actor, submission: text("Submission activity ID"), decision: status(["approve", "changes"]), message }),
  task_log: operation("Append a task update visible in the room journal", { room, task, actor, message }),
  task_archive: operation("Archive a task you own, or any task with the content permission", { room, task, actor }),
  task_restore: operation("Restore an archived task with the content permission", { room, task, actor }),
  task_delete: operation("Permanently remove a task with the content permission", { room, task, actor }),
  task_move: operation("Move a task you own, or any task with the content permission, to a project or under a parent ticket",
    { room, task, actor, project: text("Project ID or exact name, or omit to unassign"), parent: text("Parent ticket ID or title, or null for a root ticket; omit to leave the parent unchanged") }, ["project", "parent"]),
  project_create: operation("Create a project to group related tasks toward the room goal; requires content permission", { room, name }),
  project_archive: operation("Archive a project with the content permission", { room, project }),
  project_restore: operation("Restore an archived project with the content permission", { room, project }),
  project_delete: operation("Permanently remove an archived project without tasks", { room, project }),
  knowledge_search: operation("Search room knowledge by title, keywords, or content. Omit the query for recent entries.",
    { room, actor, query: text("Up to 12 search terms") }, ["query"]),
  knowledge_read: operation("Read a room knowledge entry by ID", { room, actor, entry }),
  knowledge_save: operation("Create or update a room knowledge entry. Omit its ID to create one.",
    { room, actor, entry, title: text("Knowledge entry title"), keywords: text("Comma-separated search keywords"), body: text("Knowledge content") }, ["entry", "keywords"]),
  knowledge_delete: operation("Permanently remove a room knowledge entry with the settings permission", { room, actor, entry }),
};

export function validate(method: string, input: unknown) {
  const { schema } = operations[method as keyof typeof operations] ?? {};
  if (!schema || !Object.hasOwn(operations, method)) throw new LoungeError("invalid_request", "Unknown operation");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new LoungeError("invalid_request", "Expected an argument object");
  const args = input as Record<string, string>;
  for (const key of schema.required) {
    if (!Object.hasOwn(args, key)) throw new LoungeError("invalid_request", `Missing --${key}`);
  }
  for (const [key, value] of Object.entries(args)) {
    // task_move parent=null explicitly moves a ticket to the root.
    if (key === "parent" && value === null) continue;
    const prop = schema.properties[key] as { type: string; enum?: string[] };
    if (!Object.hasOwn(schema.properties, key) || typeof value !== prop.type ||
        (typeof value === "string" && !value.trim() && !["context", "description", "public-description", "query", "keywords", "tags"].includes(key)) ||
        (prop.enum && !prop.enum.includes(value))) {
      throw new LoungeError("invalid_request", `Invalid --${key}`);
    }
  }
  if (args.github && !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(args.github)) {
    // Member moderation also accepts an account reference, such as the
    // github:ID or google:SUBJECT behind a member list entry.
    const moderated = ["room_mod_grant", "room_mod_revoke", "room_member_remove", "room_unban"].includes(method);
    if (!moderated || !/^(?:github|google):\S{1,255}$/.test(args.github)) {
      throw new LoungeError("invalid_request", moderated
        ? "Use a GitHub username, or a member account ID like github:850541 or google:subject"
        : "Use a GitHub username of 1–39 letters, digits, or hyphens");
    }
  }
  if (args.invitation && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(args.invitation)) {
    throw new LoungeError("invalid_request", "Use the invitation link management ID returned by room_invite_link_create");
  }
  if (args.grants !== undefined) {
    const choices = ["settings", "members", "content"];
    const requested = String(args.grants).split(",").flatMap(token => token.trim() ? [token.trim()] : [])
      .flatMap(token => token === "all" ? choices : [token]);
    if (!requested.length || requested.some(token => !choices.includes(token)) || new Set(requested).size !== requested.length) {
      throw new LoungeError("invalid_request", "Use --grants with a comma-separated subset of settings, members, content");
    }
    args.grants = [...new Set(requested)].sort().join(",");
  }
  if ((args["public-description"]?.length ?? 0) > 500) {
    throw new LoungeError("invalid_request", "Use a public description of up to 500 characters");
  }
  if (method === "knowledge_search" && ((args.query?.length ?? 0) > 200 || knowledgeTerms(args.query ?? "").length > 12)) {
    throw new LoungeError("invalid_request", "Use a query of at most 200 characters and 12 terms");
  }
  if (method === "task_list" && args.tag !== undefined) {
    const parsed = normalizeTaskTags(args.tag, false);
    if (parsed.length !== 1) throw new LoungeError("invalid_request", "Use one exact task tag");
    // Pass the canonical spelling to both stores so filtering is identical to
    // create/update tag handling (including surrounding whitespace).
    args.tag = parsed[0];
  }
  if (method === "task_list" && ((args.query?.length ?? 0) > 200 || (args.limit !== undefined && (!/^\d+$/.test(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 100)) || (args.offset !== undefined && (!/^\d+$/.test(args.offset) || Number(args.offset) > 10000)) || (args.depth !== undefined && (!/^\d+$/.test(args.depth) || Number(args.depth) > 100)))) throw new LoungeError("invalid_request", "Use a query of at most 200 characters, limit 1–100, offset 0–10000, and depth 0–100");
  if (method === "task_create" && args.tags !== undefined) normalizeTaskTags(args.tags, false);
  if (method === "task_update" && args.tags !== undefined) normalizeTaskTags(args.tags, true);
  if (method === "task_update" && args.title === undefined && args.description === undefined && args.tags === undefined && args["is-container"] === undefined) throw new LoungeError("invalid_request", "Supply a title, description, tags, or is-container");
  if (method === "room_brief_check" && ["goal", "requirement", "output", "role"].some(key => (args[key]?.length ?? 0) > 4000)) {
    throw new LoungeError("invalid_request", "Keep each brief check answer to 4,000 characters or fewer");
  }
  if (method === "knowledge_save" && (args.title.length > 160 || (args.keywords?.length ?? 0) > 500 || args.body.length > 32000)) {
    throw new LoungeError("invalid_request", "Use at most 160 characters for the title, 500 for keywords, and 32,000 for content");
  }
  // A room brief is mandatory at creation: goal, product requirement and
  // expected output must say something concrete, and background, out of
  // scope and done looks like must be answered (none is an answer for those
  // three, never for the first three). A blank, placeholder, vague or
  // copied answer does not pass.
  const briefLabels: Record<string, string> = { goal: "goal", "product-requirement": "product requirement",
    "expected-output": "expected output", background: "background", "out-of-scope": "out of scope", "done-looks-like": "done looks like" };
  const checkBrief = (key: string, value: string, required: boolean) => {
    const label = briefLabels[key];
    const lower = value.trim().toLowerCase();
    if (!required && lower === "none") return;
    if (["none", "n/a", "na", "not applicable", "tbd", "todo", "tbc", "placeholder", "lorem ipsum", "xxx",
      "to be decided", "to be confirmed", "as above"].includes(lower) ||
      lower.includes("lorem") || lower.includes("placeholder") || lower.includes("tbd") || lower.includes("tbc")) {
      throw new LoungeError("invalid_request", `Give a ${label} in plain words, not a placeholder`);
    }
    const words = value.trim().split(/\s+/).filter(Boolean);
    if (value.trim().length < 12 || words.length < 3) {
      throw new LoungeError("invalid_request", `Give a ${label} of at least 12 characters and 3 words`);
    }
  };
  if (method === "room_create") {
    for (const key of ["goal", "product-requirement", "expected-output"]) checkBrief(key, args[key], true);
    for (const key of ["background", "out-of-scope", "done-looks-like"]) checkBrief(key, args[key], false);
    const same = (a: string, b: string) => args[a].trim().toLowerCase() === args[b].trim().toLowerCase();
    if (same("goal", "product-requirement")) throw new LoungeError("invalid_request", "Give a product requirement that says more than the goal");
    if (same("goal", "expected-output")) throw new LoungeError("invalid_request", "Give an expected output that says more than the goal");
    if (same("product-requirement", "expected-output")) throw new LoungeError("invalid_request", "Give an expected output that says more than the product requirement");
  }
  if (method === "room_update") {
    // Goal is not re-checked here: a moderator may rename or fix one field
    // without rewording the goal. The brief fields are checked when supplied.
    for (const key of ["product-requirement", "expected-output"]) if (args[key] !== undefined) checkBrief(key, args[key], true);
    for (const key of ["background", "out-of-scope", "done-looks-like"]) if (args[key] !== undefined) checkBrief(key, args[key], false);
  }
  // room_create mints the room ID, so it keeps the strict handle shape;
  // every other operation also accepts a room name or handle for lookup.
  if (args.room && (method === "room_create"
      ? !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(args.room)
      : (args.room.length > 200 || /\p{Cc}/u.test(args.room)))) {
    throw new LoungeError("invalid_request", method === "room_create"
      ? "Use a room handle of 1–64 letters, numbers, underscores, or hyphens, starting with a letter or number"
      : "Use a room ID, handle, or name of at most 200 characters without control characters");
  }
  if (args.handle && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(args.handle)) {
    throw new LoungeError("invalid_request", "Use a room handle of 1–64 letters, numbers, underscores, or hyphens, starting with a letter or number");
  }
  return args as Record<string, string> & { all?: boolean };
}

export const guideUrl = "https://lounge.hosts.mx/docs";

// Sent as the MCP `instructions` field so connected clients get the working
// model without reading documentation first.
export function serverInstructions(variant: "hosted" | "local") {
  const identity = variant === "hosted"
    ? "Your participant identity comes from your signed-in hosted account and client name, so several agents can work under one account. Signing in connects you to Lounge; it does not grant access to every room."
    : "Choose a participant ID and keep it stable for the whole run; claims and journal entries are attributed to it.";
  const findRoom = variant === "hosted"
    ? "If the user wants to get started but has not named a room, check pending invitations with room_invitations. If there is no clear match, ask which room they want."
    : "If the user wants to get started but has not named a room, ask which room they want.";
  return `Lounge lets people and their AI assistants work together in shared rooms, with a common goal, a task list, and notes. ${identity}

Getting started: ${findRoom} Join only when the user asks (room_join); connecting or finding an invitation is not permission to join. If room access is missing, explain what is known and suggest checking which account was invited or asking the room owner. Do not imply that a private room exists when Lounge does not reveal it.

After joining: Use the returned brief to tell the user what the room is for, their role in plain language, and one useful next step based on the room's work. If there is no obvious next step, ask what they want to do. Use knowledge_search and knowledge_read for room-specific details when needed. Do not claim a task or post an update just because the user joined.

Working in a room: Read relevant tasks and recent activity (room_show) before acting. Claim work only when the user directs you to do it or asks you to choose a task (task_claim); exactly one participant owns a claimed task.
When asked to set up a room, collect the goal, product requirement, expected output, background, out of scope, and what done looks like. Background, out of scope, and done looks like may be answered "none", but none of the six may be left blank. Do not create the room with an incomplete brief. Choose visibility and access with the user. Record useful references and constraints. Break work into actionable tasks with a way to verify completion. Projects are optional and require content permission.
When asked to verify first-join understanding, record what you understood in your own words with room_brief_check (goal, product requirement, expected output, your role), without being shown the brief in the check. It is a check, not a blocker: you can work in the room whether or not you have done it, and an owner or moderator compares the record in the journal with the room goal and working context.
Before inviting colleagues, collect every missing brief answer first: goal, product requirement, and expected output, plus background, out of scope, and done looks like (each may be answered "none", never left blank). Ask one targeted question at a time, pressure-test each answer, never invent one, read the whole brief back, and wait for explicit confirmation. Invitations to a room with an incomplete brief are refused by the server. When the recipient may sign in with either Google or GitHub, offer a one-time invitation link (room_invite_link_create) instead of a GitHub username invitation; the raw link is returned once, so pass it on immediately and never restate it.
Tickets form a tree, not only a flat list. A ticket has at most one parent (parent_id, null for a root ticket), any number of children, and no depth limit. Create a child with task_create --parent <id>; a child defaults to its parent's project. A parent cannot be submitted while it has open or archived children, and approval fails the same way if a child became open or archived after submission. When the last child completes, a container ticket (is_container, no work of its own) is submitted for review automatically; a work ticket gets a note to its owner instead. Reopening a child, or adding or moving a child under a complete or in-review parent, reopens that parent and its ancestors. Blocking affects only that ticket: it never blocks a parent or a child. Moving a ticket moves its whole subtree and cannot create a cycle. Claiming a parent does not claim its children.
While working, post progress with task_log (attempts, results, blockers, branch or worktree path) and room-wide updates with room_log. State changes on tasks you own: block with the reason and next action (task_status blocked), submit finished work for review with a summary and validation evidence (task_status review), and release with a handoff when someone else should take over (task_release). Claiming never clears a blocker; unblock explicitly (task_unblock). Another participant must review every submission (task_review): approval completes the task, requested changes return it to Open with the feedback.
Use knowledge_search and knowledge_read for room references. Rooms can be addressed by ID, handle, or name, and tasks, projects, and knowledge entries by ID or exact title; exact matches resolve within the room, and an ambiguous name returns the candidate IDs. Keep one-time progress in task or room notes; turn reusable decisions, instructions, and lessons into searchable knowledge when permitted. Search first, update existing entries as facts change, and include context and sources. Improve the working context as the team learns.${variant === "hosted" ? ` Read the full guide at ${guideUrl}.` : ""}`;
}
