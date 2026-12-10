import { Database } from "bun:sqlite";
import { LoungeError, validate } from "../../../packages/protocol";
import { knowledgeFields, knowledgePageSize, knowledgeSearch, knowledgeTerms, normalizeKnowledgeText } from "../../../packages/protocol/knowledge";

type Value = string | number | null;
type Room = { id: string; goal: string; context: string; status: "active" | "closed" };
type Task = { id: string; title: string; status: string; owner: string | null; archived: number; claimed_at: string | null; last_activity_at: string | null };
const staleClaimTimeoutMs = 24 * 60 * 60 * 1000;

export function openStore(path: string) {
  const db = new Database(path);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL,
        product_requirement TEXT NOT NULL DEFAULT '', expected_output TEXT NOT NULL DEFAULT '',
        background TEXT NOT NULL DEFAULT '', out_of_scope TEXT NOT NULL DEFAULT '',
        done_looks_like TEXT NOT NULL DEFAULT '',
        context TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active'
      );
      CREATE TABLE IF NOT EXISTS members (
        room TEXT NOT NULL REFERENCES rooms(id), actor TEXT NOT NULL, name TEXT NOT NULL,
        PRIMARY KEY (room, actor)
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id),
        title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
        owner TEXT, archived INTEGER NOT NULL DEFAULT 0, claimed_at TEXT, last_activity_at TEXT,
        FOREIGN KEY (room, owner) REFERENCES members(room, actor)
      );
      CREATE TABLE IF NOT EXISTS activity (
        id INTEGER PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id),
        task TEXT REFERENCES tasks(id), actor TEXT, kind TEXT NOT NULL,
        message TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_room ON tasks(room);
      CREATE INDEX IF NOT EXISTS activity_room ON activity(room, id);
      CREATE INDEX IF NOT EXISTS activity_task ON activity(task, id);
      CREATE TABLE IF NOT EXISTS room_knowledge (
        id TEXT PRIMARY KEY NOT NULL, room TEXT NOT NULL REFERENCES rooms(id), title TEXT NOT NULL,
        keywords TEXT NOT NULL, body TEXT NOT NULL, search_text TEXT NOT NULL,
        updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS room_knowledge_recent ON room_knowledge(room, updated_at DESC, id);
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  if (!db.query("PRAGMA table_info(tasks)").all().some(column => column.name === "archived")) {
    db.exec("ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  }
  for (const column of ["claimed_at", "last_activity_at"]) {
    if (!db.query("PRAGMA table_info(tasks)").all().some(item => item.name === column)) {
      db.exec(`ALTER TABLE tasks ADD COLUMN ${column} TEXT`);
    }
  }
  db.exec(`UPDATE tasks SET claimed_at = (SELECT created_at FROM activity WHERE activity.task = tasks.id AND activity.kind = 'task_claimed' ORDER BY activity.id DESC LIMIT 1),
    last_activity_at = (SELECT created_at FROM activity WHERE activity.task = tasks.id AND activity.kind = 'task_claimed' ORDER BY activity.id DESC LIMIT 1)
    WHERE owner IS NOT NULL AND claimed_at IS NULL`);
  for (const column of ["product_requirement", "expected_output", "background", "out_of_scope", "done_looks_like"]) {
    if (!db.query("PRAGMA table_info(rooms)").all().some(item => item.name === column)) {
      db.exec(`ALTER TABLE rooms ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
  }

  const run = (sql: string, ...args: Value[]) => db.query(sql).run(...args);
  const get = <T>(sql: string, ...args: Value[]) => db.query<T, Value[]>(sql).get(...args);
  const all = (sql: string, ...args: Value[]) => db.query(sql).all(...args);

  function event(room: string, task: string | null, actor: string | null, kind: string, message: string | null = null) {
    const created_at = new Date().toISOString();
    const { lastInsertRowid: id } = run(
      "INSERT INTO activity (room, task, actor, kind, message, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      room, task, actor, kind, message, created_at,
    );
    return { id, room, task, actor, kind, message, created_at };
  }

  // Identifiers accept the ID first, then an exact (case-insensitive) name
  // within the same scope. Several matches stay ambiguous so callers get the
  // candidate IDs instead of an arbitrary pick.
  function resolveRoom(value: string) {
    const matches = all("SELECT * FROM rooms WHERE name = ? COLLATE NOCASE", value) as Room[];
    if (matches.length > 1) {
      throw new LoungeError("conflict", `Several rooms are named "${value}"; use the room ID: ${matches.map(room => room.id).join(", ")}`);
    }
    return matches[0] ?? null;
  }
  function resolveTask(room: string, value: string) {
    const byId = get<Task>("SELECT * FROM tasks WHERE room = ? AND id = ?", room, value);
    if (byId) return byId;
    const matches = all("SELECT * FROM tasks WHERE room = ? AND title = ? COLLATE NOCASE", room, value) as Task[];
    if (matches.length > 1) {
      throw new LoungeError("conflict", `Several tasks are titled "${value}" in ${room}; use the task ID: ${matches.map(task => task.id).join(", ")}`);
    }
    return matches[0] ?? null;
  }
  function resolveEntry(room: string, value: string) {
    const byId = get<{ id: string; title: string }>("SELECT id, title FROM room_knowledge WHERE room = ? AND id = ?", room, value);
    if (byId) return byId;
    const matches = all("SELECT id, title FROM room_knowledge WHERE room = ? AND title = ? COLLATE NOCASE", room, value) as { id: string; title: string }[];
    if (matches.length > 1) {
      throw new LoungeError("conflict", `Several knowledge entries are titled "${value}" in ${room}; use the entry ID: ${matches.map(entry => entry.id).join(", ")}`);
    }
    return matches[0] ?? null;
  }

  function execute(method: string, input: unknown) {
    const a = validate(method, input);
    const hostedOnly = ["room_invite", "room_invitations", "room_mod_grant", "room_mod_revoke", "room_member_remove", "room_unban",
      "project_create", "project_archive", "project_restore", "project_delete", "task_move"];
    if (a.handle !== undefined) throw new LoungeError("invalid_request", "Renaming a room handle is available on hosted Lounge");
    if (hostedOnly.includes(method) || a.visibility !== undefined ||
        a["public-description"] !== undefined || a["self-join"] !== undefined) {
      throw new LoungeError("invalid_request", "Room visibility, self-join, roles, projects, and GitHub invitations are available on hosted Lounge");
    }
    const { actor, name, goal, context, status, title, description, message } = a;
    let room = a.room;
    if (method === "room_list") {
      return { rooms: all("SELECT id, name, goal, status FROM rooms WHERE status = 'active' OR ? ORDER BY id", a.all === true ? 1 : 0) };
    }
    // room_create mints the ID from --room, so it never resolves by name.
    const currentRoom = method === "room_create"
      ? get<Room>("SELECT * FROM rooms WHERE id = ?", room)
      : get<Room>("SELECT * FROM rooms WHERE id = ?", room)
        ?? resolveRoom(room);
    if (currentRoom) room = currentRoom.id;
    if (method === "room_create") {
      if (currentRoom) throw new LoungeError("conflict", `Room ${room} already exists`);
      run("INSERT INTO rooms (id, name, goal, product_requirement, expected_output, background, out_of_scope, done_looks_like, context) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        room, name, goal, a["product-requirement"], a["expected-output"], a.background, a["out-of-scope"], a["done-looks-like"], context ?? "");
      return get("SELECT * FROM rooms WHERE id = ?", room);
    }
    if (!currentRoom) throw new LoungeError("not_found", `Room ${a.room} was not found`);
    let task = a.task;
    const currentTask = task ? resolveTask(room, task) : null;
    if (currentTask) task = currentTask.id;
    if (task && !currentTask) throw new LoungeError("not_found", `Task ${a.task} was not found in ${room}`);
    switch (method) {
      case "room_show":
        return {
          ...currentRoom,
          members: all("SELECT actor, name FROM members WHERE room = ? ORDER BY actor", room),
          recent_activity: all("SELECT * FROM (SELECT * FROM activity WHERE room = ? ORDER BY id DESC LIMIT 20) ORDER BY id", room),
        };
      case "room_journal":
        return { entries: all("SELECT * FROM activity WHERE room = ? ORDER BY id", room) };
      case "task_list":
        if (a.project) throw new LoungeError("invalid_request", "Projects are available on hosted Lounge");
        return { tasks: all(`SELECT * FROM tasks WHERE room = ? AND (? = 1 OR archived = 0)
          AND (? IS NULL OR status = ?) AND (? IS NULL OR owner = ?)
          AND (? IS NULL OR instr(lower(title || ' ' || description), lower(?)) > 0)
          ORDER BY rowid LIMIT ? OFFSET ?`, room, a.archived === true ? 1 : 0, a.status ?? null, a.status ?? null,
          a.owner ?? null, a.owner ?? null, a.query ?? null, a.query ?? null, Number(a.limit ?? 100), Number(a.offset ?? 0)) };
      case "task_show":
        return { ...currentTask, room_context: { goal: currentRoom.goal, context: currentRoom.context },
          activity: all("SELECT * FROM activity WHERE task = ? ORDER BY id", task) };
      case "room_update": {
        const brief = { productRequirement: a["product-requirement"], expectedOutput: a["expected-output"],
          background: a.background, outOfScope: a["out-of-scope"], doneLooksLike: a["done-looks-like"] };
        if ([name, goal, context, status, brief.productRequirement, brief.expectedOutput,
            brief.background, brief.outOfScope, brief.doneLooksLike].every(value => value === undefined)) {
          throw new LoungeError("invalid_request", "Supply a room field to update");
        }
        if (status === "closed" && get("SELECT id FROM tasks WHERE room = ? AND owner IS NOT NULL", room)) {
          throw new LoungeError("conflict", "Release or complete all claimed tasks before closing the room");
        }
        run(`UPDATE rooms SET name = coalesce(?, name), goal = coalesce(?, goal),
          product_requirement = coalesce(?, product_requirement), expected_output = coalesce(?, expected_output),
          background = coalesce(?, background), out_of_scope = coalesce(?, out_of_scope),
          done_looks_like = coalesce(?, done_looks_like),
          context = coalesce(?, context), status = coalesce(?, status) WHERE id = ?`,
          name ?? null, goal ?? null, brief.productRequirement ?? null, brief.expectedOutput ?? null,
          brief.background ?? null, brief.outOfScope ?? null, brief.doneLooksLike ?? null,
          context ?? null, status ?? null, room);
        return get("SELECT * FROM rooms WHERE id = ?", room);
      }
    }

    const member = get("SELECT actor FROM members WHERE room = ? AND actor = ?", room, actor);
    if (method === "knowledge_search" || method === "knowledge_read" || method === "knowledge_save" || method === "knowledge_delete") {
      if (!member) throw new LoungeError("membership_required", `Join room ${room} as ${actor} first`);
      if (method === "knowledge_search") {
        const terms = knowledgeTerms(a.query ?? "");
        const matches = all(knowledgeSearch(terms), room, ...terms);
        return { entries: matches.slice(0, knowledgePageSize), more: matches.length > knowledgePageSize };
      }
      const read = (id: string) => get(`SELECT ${knowledgeFields} FROM room_knowledge WHERE room = ? AND id = ?`, room, id);
      if (method === "knowledge_read") {
        const resolved = resolveEntry(room, a.entry);
        if (!resolved) throw new LoungeError("not_found", "Knowledge entry not found in this room");
        return read(resolved.id);
      }
      if (method === "knowledge_delete") {
        if (currentRoom.status === "closed") throw new LoungeError("conflict", `Room ${room} is closed`);
        const existing = resolveEntry(room, a.entry);
        if (!existing) throw new LoungeError("not_found", "Knowledge entry not found in this room");
        run("DELETE FROM room_knowledge WHERE room = ? AND id = ?", room, existing.id);
        event(room, null, actor, "knowledge_deleted", `Removed knowledge entry ${existing.title}`);
        return { room, entry: existing.id, deleted: true };
      }
      if (currentRoom.status === "closed") throw new LoungeError("conflict", `Room ${room} is closed`);
      const resolvedEntry = a.entry ? resolveEntry(room, a.entry) : null;
      const id = resolvedEntry?.id ?? a.entry ?? crypto.randomUUID();
      const keywords = a.keywords?.trim() ?? "";
      const values = [title.trim(), keywords, a.body, normalizeKnowledgeText(`${title} ${keywords} ${a.body}`), actor, new Date().toISOString()];
      if (a.entry) {
        const updated = run(`UPDATE room_knowledge SET title = ?, keywords = ?, body = ?, search_text = ?, updated_by = ?, updated_at = ?
          WHERE room = ? AND id = ?`, ...values, room, id);
        if (!updated.changes) throw new LoungeError("not_found", "Knowledge entry not found in this room");
      } else {
        run(`INSERT INTO room_knowledge (id, room, title, keywords, body, search_text, updated_by, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, id, room, ...values);
      }
      event(room, null, actor, "knowledge_saved", title.trim());
      return read(id);
    }
    if (currentRoom.status === "closed") throw new LoungeError("conflict", `Room ${room} is closed`);
    if (method === "room_join") {
      if (!member) {
        run("INSERT INTO members (room, actor, name) VALUES (?, ?, ?)", room, actor, name ?? actor);
        event(room, null, actor, "room_joined");
      } else if (name) {
        run("UPDATE members SET name = ? WHERE room = ? AND actor = ?", name, room, actor);
      }
      return get("SELECT * FROM members WHERE room = ? AND actor = ?", room, actor);
    }
    if (!member) throw new LoungeError("membership_required", `Join room ${room} as ${actor} first`);

    switch (method) {
      case "room_leave":
        if (get("SELECT id FROM tasks WHERE room = ? AND owner = ?", room, actor)) {
          throw new LoungeError("conflict", "Release or complete your claimed tasks before leaving");
        }
        run("DELETE FROM members WHERE room = ? AND actor = ?", room, actor);
        return event(room, null, actor, "room_left");
      case "room_log":
        return event(room, null, actor, "room_note", message);
      case "task_create": {
        const id = crypto.randomUUID();
        run("INSERT INTO tasks (id, room, title, description) VALUES (?, ?, ?, ?)", id, room, title, description ?? "");
        event(room, id, actor, "task_created", title);
        return get("SELECT * FROM tasks WHERE id = ?", id);
      }
      case "task_update": {
        const creator = get<{ actor: string }>("SELECT actor FROM activity WHERE room = ? AND task = ? AND kind = 'task_created' ORDER BY id LIMIT 1", room, task);
        if (currentTask?.archived || !((currentTask?.status === "open" && !currentTask.owner && creator?.actor === actor) || (currentTask?.status === "in_progress" && currentTask.owner === actor))) throw new LoungeError("conflict", "Only the author of an open task or the current claimant can edit it");
        run("UPDATE tasks SET title = coalesce(?, title), description = coalesce(?, description) WHERE room = ? AND id = ?", title ?? null, description ?? null, room, task);
        event(room, task, actor, "task_updated", "Task content updated");
        return get("SELECT * FROM tasks WHERE id = ?", task);
      }
      case "task_archive": {
        const result = run("UPDATE tasks SET archived = 1 WHERE room = ? AND id = ? AND archived = 0", room, task);
        if (!result.changes) throw new LoungeError("conflict", "The task is already archived");
        event(room, task, actor, "task_archived");
        return get("SELECT * FROM tasks WHERE id = ?", task);
      }
      case "task_restore": {
        const result = run("UPDATE tasks SET archived = 0 WHERE room = ? AND id = ? AND archived = 1", room, task);
        if (!result.changes) throw new LoungeError("conflict", "The task is not archived");
        event(room, task, actor, "task_restored");
        return get("SELECT * FROM tasks WHERE id = ?", task);
      }
      case "task_delete": {
        run("UPDATE activity SET task = NULL WHERE room = ? AND task = ?", room, task);
        const result = run("DELETE FROM tasks WHERE room = ? AND id = ?", room, task);
        if (!result.changes) throw new LoungeError("not_found", `Task ${task} was not found in ${room}`);
        event(room, null, actor, "task_deleted", currentTask?.title ?? null);
        return { room, task, deleted: true };
      }
      case "task_log":
        {
          const logged = event(room, task, actor, "task_note", message);
          if (currentTask?.owner === actor) run("UPDATE tasks SET last_activity_at = ? WHERE id = ? AND owner = ?", logged.created_at, task, actor);
          return logged;
        }
      case "task_review": {
        const submission = get<{ id: number; actor: string }>("SELECT id, actor FROM activity WHERE room = ? AND task = ? AND kind = 'task_review' ORDER BY id DESC LIMIT 1", room, task);
        if (currentTask?.status !== "review" || !submission || String(submission.id) !== a.submission) throw new LoungeError("conflict", "Submission changed; reload the task");
        if (submission.actor === actor) throw new LoungeError("forbidden", "Another participant must review this submission");
        const result = run("UPDATE tasks SET status = ? WHERE room = ? AND id = ? AND status = 'review' AND archived = 0", a.decision === "approve" ? "complete" : "open", room, task);
        if (!result.changes) throw new LoungeError("conflict", "Task is unavailable for review");
        event(room, task, actor, a.decision === "approve" ? "task_complete" : "task_changes_requested", message);
        return get("SELECT * FROM tasks WHERE id = ?", task);
      }
      case "task_unblock": {
        const result = run("UPDATE tasks SET status = 'open', owner = NULL WHERE room = ? AND id = ? AND status = 'blocked' AND owner IS NULL AND archived = 0", room, task);
        if (!result.changes) throw new LoungeError("conflict", "Only an unarchived blocked task can be unblocked");
        event(room, task, actor, "task_unblocked", message);
        return get("SELECT * FROM tasks WHERE id = ?", task);
      }
      case "task_claim": {
        const claimedAt = new Date().toISOString();
        const result = run("UPDATE tasks SET owner = ?, status = 'in_progress', claimed_at = ?, last_activity_at = ? WHERE id = ? AND owner IS NULL AND status = 'open' AND archived = 0", actor, claimedAt, claimedAt, task);
        if (!result.changes) throw new LoungeError("conflict", "Task is already claimed or complete");
        event(room, task, actor, "task_claimed");
        return { ...get("SELECT * FROM tasks WHERE id = ?", task),
          room_context: { goal: currentRoom.goal, context: currentRoom.context } };
      }
      case "task_takeover": {
        if (!message?.trim()) throw new LoungeError("invalid_request", "Taking over a stale task requires a handoff note with the current branch, worktree, PR state, and takeover plan");
        if (!currentTask?.owner) throw new LoungeError("conflict", "Task is not currently claimed");
        if (currentTask.owner === actor) throw new LoungeError("conflict", "A task must be taken over by another participant");
        const staleAt = currentTask.last_activity_at ?? currentTask.claimed_at;
        if (!staleAt || Date.now() - Date.parse(staleAt) < staleClaimTimeoutMs) throw new LoungeError("conflict", "Task claim is still active");
        const claimedAt = new Date().toISOString();
        const result = run("UPDATE tasks SET owner = ?, status = 'in_progress', claimed_at = ?, last_activity_at = ? WHERE id = ? AND owner = ? AND status = 'in_progress' AND archived = 0", actor, claimedAt, claimedAt, task, currentTask.owner);
        if (!result.changes) throw new LoungeError("conflict", "Task claim changed; retry after reloading");
        event(room, task, actor, "task_taken_over", message);
        return { ...get("SELECT * FROM tasks WHERE id = ?", task), room_context: { goal: currentRoom.goal, context: currentRoom.context } };
      }
      case "task_release":
      case "task_status": {
        if (currentTask?.owner !== actor) throw new LoungeError("conflict", "You must own the task");
        if (currentTask.archived) throw new LoungeError("conflict", "Restore the task before changing its status");
        if (status === "complete") throw new LoungeError("forbidden", "Another participant must review the submission");
        if (status === "blocked" && !message?.trim()) throw new LoungeError("invalid_request", "Blocking requires a reason and next action");
        if (status === "review" && !message?.trim()) throw new LoungeError("invalid_request", "Submitting for review requires a summary and validation evidence");
        const next = method === "task_release" ? (currentTask.status === "blocked" ? "blocked" : "open") : status;
        const owner = method === "task_release" || next === "blocked" || next === "review" || next === "complete" ? null : actor;
        const updatedAt = new Date().toISOString();
        run("UPDATE tasks SET status = ?, owner = ?, last_activity_at = CASE WHEN ? IS NOT NULL THEN ? ELSE NULL END WHERE id = ?", next, owner, owner, updatedAt, task);
        event(room, task, actor, method === "task_release" ? "task_released" : `task_${next}`, message ?? null);
        break;
      }
      default:
        throw new LoungeError("invalid_request", "Unknown operation");
    }
    return get("SELECT * FROM tasks WHERE id = ?", task);
  }

  return { execute: db.transaction(execute).immediate, close: () => db.close() };
}
