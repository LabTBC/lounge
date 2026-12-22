import { Database } from "bun:sqlite";
import { LoungeError, normalizeTaskTags, validate } from "../../../packages/protocol";
import { parseBrief } from "../../../packages/protocol/brief";
import { knowledgeFields, knowledgePageSize, knowledgeSearch, knowledgeTerms, normalizeKnowledgeText } from "../../../packages/protocol/knowledge";
import { rollupTasks, taskRollupFields, type RollupTask } from "../../../packages/protocol/container-rollup";
import containerStatusJournalSql from "../../cloudflare/migrations/0021_container_status_journal.sql" with { type: "text" };

type Value = string | number | null;
type Room = { id: string; goal: string; context: string; status: "active" | "closed" };
type Task = { id: string; title: string; description: string; status: string; owner: string | null; archived: number; claimed_at: string | null; last_activity_at: string | null; parent_id: string | null; is_container: number; project_id: string | null };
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
        parent_id TEXT REFERENCES tasks(id), is_container INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (room, owner) REFERENCES members(room, actor)
      );
      CREATE INDEX IF NOT EXISTS tasks_room_parent ON tasks(room, parent_id);
      CREATE TABLE IF NOT EXISTS activity (
        id INTEGER PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id),
        task TEXT REFERENCES tasks(id), actor TEXT, kind TEXT NOT NULL,
        message TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_room ON tasks(room);
      CREATE TABLE IF NOT EXISTS task_tags (
        room TEXT NOT NULL REFERENCES rooms(id), task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        tag TEXT NOT NULL, PRIMARY KEY (room, task, tag)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS task_tags_room_tag ON task_tags(room, tag, task);
      CREATE INDEX IF NOT EXISTS task_tags_exact ON task_tags(room, tag);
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
  const taskColumns = db.query("PRAGMA table_info(tasks)").all().map(column => column.name);
  if (!taskColumns.includes("parent_id")) db.exec("ALTER TABLE tasks ADD COLUMN parent_id TEXT REFERENCES tasks(id)");
  if (!taskColumns.includes("is_container")) db.exec("ALTER TABLE tasks ADD COLUMN is_container INTEGER NOT NULL DEFAULT 0");
  db.exec("CREATE INDEX IF NOT EXISTS tasks_room_parent ON tasks(room, parent_id)");
  for (const column of ["claimed_at", "last_activity_at"]) {
    if (!taskColumns.includes(column)) {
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
  db.transaction(() => {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'container_status_journal'").get()) {
      db.exec(containerStatusJournalSql);
    }
  }).immediate();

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
    const hostedOnly = ["room_invite", "room_invite_resend", "room_invite_revoke", "room_invitations", "room_invite_link_create", "room_invite_link_list", "room_invite_link_revoke", "room_mod_grant", "room_mod_revoke", "room_member_remove", "room_unban",
      "project_create", "project_archive", "project_restore", "project_delete"];
    if (a.handle !== undefined) throw new LoungeError("invalid_request", "Renaming a room handle is available on hosted Lounge");
    // task_move is hosted-only for projects, but a parent-only move works locally.
    if (method === "task_move" && (a as Record<string, unknown>).project !== undefined) {
      throw new LoungeError("invalid_request", "Projects are available on hosted Lounge");
    }
    if (hostedOnly.includes(method) || a.visibility !== undefined ||
        a["public-description"] !== undefined || a["self-join"] !== undefined) {
      throw new LoungeError("invalid_request", "Room visibility, self-join, roles, projects, and invitations are available on hosted Lounge");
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

    // Nested tickets (design docs/nested-tickets.md). All tree walking here
    // is iterative, with an explicit stack and a visited set, never recursion.
    const taskById = (id: string) => get<Task>("SELECT * FROM tasks WHERE room = ? AND id = ?", room, id);
    const childrenOf = (parentId: string) => all("SELECT * FROM tasks WHERE room = ? AND parent_id = ? ORDER BY rowid", room, parentId) as Task[];
    function descendantsOf(rootId: string): Task[] {
      const out: Task[] = [];
      const seen = new Set([rootId]);
      const stack = [rootId];
      while (stack.length) {
        for (const child of childrenOf(stack.pop()!)) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          out.push(child);
          stack.push(child.id);
        }
      }
      return out;
    }
    function ancestorsOf(row: Task): Task[] {
      const out: Task[] = [];
      const seen = new Set<string>();
      let current: Task | null | undefined = row;
      while (current?.parent_id) {
        if (seen.has(current.parent_id)) break;
        seen.add(current.parent_id);
        const parent = taskById(current.parent_id);
        if (!parent) break;
        out.push(parent);
        current = parent;
      }
      return out;
    }
    const depthOf = (row: Task) => ancestorsOf(row).length;
    const pathOf = (row: Task) => [...ancestorsOf(row).reverse().map(t => t.title), row.title];
    const roomTree = () => all("SELECT id, parent_id, status, archived, is_container FROM tasks WHERE room = ?", room) as RollupTask[];
    function systemEvent(kind: string, taskId: string | null, note: string | null) {
      return event(room, taskId, "system", kind, note);
    }
    function reopenTicket(row: Task, causeId: string, causeNote: string) {
      if (row.status === "complete") {
        run("UPDATE tasks SET status = ?, owner = NULL WHERE room = ? AND id = ? AND status = 'complete'", row.is_container ? "in_progress" : "open", room, row.id);
        systemEvent("task_reopened_by_child", row.id, `Reopened because child ${causeId} ${causeNote}`);
        return true;
      }
      if (row.status === "review") {
        run("UPDATE tasks SET status = 'in_progress' WHERE room = ? AND id = ? AND status = 'review'", room, row.id);
        systemEvent("task_reopened_by_child", row.id, `Reopened because child ${causeId} ${causeNote}`);
        return true;
      }
      return false;
    }
    function reopenAncestors(childRow: Task, causeId: string, causeNote = "reopened") {
      const reopened: string[] = [];
      for (const ancestor of ancestorsOf(childRow)) {
        if (reopenTicket(ancestor, causeId, causeNote)) reopened.push(ancestor.id);
      }
      return reopened;
    }
    function checkAutoSubmit(parentId: string | null) {
      if (!parentId) return null;
      const parent = taskById(parentId);
      if (!parent || parent.archived || !["open", "in_progress"].includes(parent.status)) return null;
      const kids = childrenOf(parentId);
      if (!kids.length) return null;
      const rollups = rollupTasks(roomTree());
      if (kids.some(k => rollups.get(k.id)?.effectiveStatus !== "complete" || k.archived)) return null;
      if (parent.is_container) {
        const summary = `All ${kids.length} children complete`;
        const evidence = `child count by status: ${kids.length} complete, 0 open`;
        run("UPDATE tasks SET status = 'review', owner = NULL WHERE room = ? AND id = ? AND status IN ('open', 'in_progress')", room, parentId);
        event(room, parentId, "system", "task_review", `Summary: ${summary}; validation: ${evidence}`);
        systemEvent("task_auto_review", parentId, `${summary}: ${kids.map(k => `${k.id} ${k.title}`).join(", ")}`);
        return { autoSubmitted: true, parent: parentId };
      }
      systemEvent("task_note", parentId, "All children complete. Submit for review when your own work is done.");
      return { noted: true, parent: parentId };
    }
    function validateParent(parentId: string | null | undefined, selfId?: string | null) {
      if (parentId === null || parentId === undefined) return null;
      const parent = taskById(parentId);
      if (!parent) throw new LoungeError("not_found", `Parent task ${parentId} was not found in ${room}`);
      if (parent.archived) throw new LoungeError("invalid_request", `Parent task ${parentId} is archived`);
      if (selfId && parent.id === selfId) throw new LoungeError("invalid_request", "A task cannot be its own parent");
      if (selfId) {
        const ancestors = ancestorsOf(parent);
        if (ancestors.some(t => t.id === selfId)) {
          throw new LoungeError("invalid_request", `Moving task ${selfId} under ${parentId} would create a cycle: ${[parentId, ...ancestors.map(t => t.id)].join(" > ")}`);
        }
      }
      return parent;
    }
    function tagsFor(taskId: string) {
      return (all("SELECT tag FROM task_tags WHERE room = ? AND task = ? ORDER BY tag", room, taskId) as { tag: string }[]).map(row => row.tag);
    }
    function setTags(taskId: string, tags: string[]) {
      run("DELETE FROM task_tags WHERE room = ? AND task = ?", room, taskId);
      for (const tag of tags) run("INSERT INTO task_tags (room, task, tag) VALUES (?, ?, ?)", room, taskId, tag);
    }
    function enrichTask(row: Task, rollups = rollupTasks(roomTree())) {
      const children = childrenOf(row.id);
      return { ...row, ...taskRollupFields(rollups.get(row.id)!), tags: tagsFor(row.id), parent_id: row.parent_id ?? null, depth: depthOf(row), is_container: Boolean(row.is_container), children: children.slice(0, 100).map(c => c.id), path: pathOf(row) };
    }
    switch (method) {
      case "room_show":
        return {
          ...currentRoom,
          members: all("SELECT actor, name FROM members WHERE room = ? ORDER BY actor", room),
          recent_activity: all("SELECT * FROM (SELECT * FROM activity WHERE room = ? ORDER BY id DESC LIMIT 20) ORDER BY id", room),
        };
      case "room_journal":
        return { entries: all("SELECT * FROM activity WHERE room = ? ORDER BY id", room) };
      case "task_list": {
        if (a.project) throw new LoungeError("invalid_request", "Projects are available on hosted Lounge");
        const tree = roomTree();
        const rollups = rollupTasks(tree);
        const matching = a.status === undefined ? null : JSON.stringify(tree.filter(row => rollups.get(row.id)?.effectiveStatus === a.status).map(row => row.id));
        const rows = all(`SELECT * FROM tasks WHERE room = ? AND (? = 1 OR archived = 0)
          AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) AND (? IS NULL OR owner = ?)
          AND (? IS NULL OR instr(lower(title || ' ' || description), lower(?)) > 0)
          AND (? IS NULL OR EXISTS (SELECT 1 FROM task_tags tt WHERE tt.room = tasks.room AND tt.task = tasks.id AND tt.tag = ?))
          ORDER BY rowid LIMIT ? OFFSET ?`, room, a.archived === true ? 1 : 0, matching, matching,
          a.owner ?? null, a.owner ?? null, a.query ?? null, a.query ?? null, a.tag ?? null, a.tag ?? null,
          a.parent !== undefined ? -1 : Number(a.limit ?? 100), a.parent !== undefined ? 0 : Number(a.offset ?? 0)) as Task[];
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
        const enriched = rows.map(row => ({ ...row, ...taskRollupFields(rollups.get(row.id)!), tags: tagsFor(row.id), parent_id: row.parent_id ?? null, is_container: Boolean(row.is_container), depth: depthFor(row.id) }));
        if (a.parent !== undefined) {
          const maxDepth = Number((a as Record<string, unknown>).depth ?? 3);
          if (a.parent === "root") {
            const offset = Number(a.offset ?? 0);
            const limit = Number(a.limit ?? 100);
            return { tasks: enriched.filter(row => row.parent_id === null).slice(offset, offset + limit) };
          }
          const parentRow = taskById(a.parent);
          if (!parentRow) throw new LoungeError("not_found", `Parent task ${a.parent} was not found in ${room}`);
          const relativeDepth = (row: Task) => {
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
          const withPath = enriched.map(row => ({ ...row, path: pathOf(row) }));
          const seen = new Set(withPath.map(r => r.id));
          const extra: any[] = [];
          for (const row of withPath) {
            let pid: string | null = row.parent_id;
            const visited = new Set<string>();
            while (pid && !visited.has(pid)) {
              visited.add(pid);
              if (!seen.has(pid)) {
                const prow = taskById(pid);
                if (!prow) break;
                seen.add(pid);
                if ((a.archived === true || !prow.archived) && (!a.status || rollups.get(prow.id)?.effectiveStatus === a.status)) {
                  extra.push(enrichTask(prow, rollups));
                }
              }
              pid = parentMap.get(pid) ?? null;
            }
          }
          return { tasks: [...withPath, ...extra] };
        }
        return { tasks: enriched };
      }
      case "task_show":
        return { ...enrichTask(currentTask as Task), room_context: { goal: currentRoom.goal, context: currentRoom.context },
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
      // First join returns the brief immediately, matching the hosted
      // store: goal, requirement, expected output, background, scope,
      // done, role, and open tasks to claim.
      const joined = get("SELECT * FROM members WHERE room = ? AND actor = ?", room, actor);
      const openTasks = all("SELECT id, title FROM tasks WHERE room = ? AND status = 'open' AND archived = 0 AND is_container = 0 ORDER BY rowid LIMIT 20", room);
      const context = currentRoom.context ?? "";
      return { ...joined, brief: { ...parseBrief(currentRoom.goal, context), context, role: "contributor", grants: null, openTasks } };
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
      case "room_brief_check": {
        // A first-join check, not a test and not a blocker: the joiner writes
        // the brief in their own words, the entry goes in the journal, and an
        // owner or moderator compares it with the room goal and context.
        const answers = { goal: a.goal ?? "", requirement: a.requirement ?? "", output: a.output ?? "", role: a.role ?? "" };
        const note = ["Goal", "Requirement", "Expected output", "My role"]
          .map((label, index) => `${label}: ${Object.values(answers)[index]}`).join("\n");
        const entry = event(room, null, actor, "brief_check", note);
        return { ...entry, answers, needs_review: true,
          room_goal: currentRoom.goal, room_context: currentRoom.context, role: "member", grants: null };
      }
      case "task_create": {
        const parentId = ((a as Record<string, unknown>).parent as string | null | undefined) ?? null;
        const isContainer = (a as Record<string, unknown>)["is-container"] === true;
        const id = crypto.randomUUID();
        let parent: Task | null = null;
        if (parentId) {
          parent = validateParent(parentId, null);
        }
        run("INSERT INTO tasks (id, room, title, description, parent_id, is_container) VALUES (?, ?, ?, ?, ?, ?)",
          id, room, title, description ?? "", parentId, isContainer ? 1 : 0);
        const taskTags = a.tags === undefined ? [] : normalizeTaskTags(a.tags, false);
        setTags(id, taskTags);
        event(room, id, actor, "task_created", title);
        if (parent) {
          reopenTicket(parent, id, "was added");
          reopenAncestors(parent, id, "was added");
        }
        return enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", id)!);
      }
      case "task_update": {
        const isContainer = (a as Record<string, unknown>)["is-container"];
        const requestedTags = a.tags === undefined ? undefined : normalizeTaskTags(a.tags, true);
        const existingTags = tagsFor(task);
        if (isContainer !== undefined) {
          if (currentTask?.status !== "open" || currentTask?.owner) {
            throw new LoungeError("invalid_request", "is-container can only change while a task is open and unowned");
          }
          run("UPDATE tasks SET title = coalesce(?, title), description = coalesce(?, description), is_container = ? WHERE room = ? AND id = ? AND archived = 0 AND status = 'open' AND owner IS NULL",
            title ?? null, description ?? null, isContainer === true ? 1 : 0, room, task);
          if (requestedTags !== undefined && JSON.stringify(existingTags) !== JSON.stringify(requestedTags)) {
            setTags(task, requestedTags);
            event(room, task, actor, "task_tags_changed", requestedTags.join(", "));
          }
          event(room, task, actor, "task_updated", `Container flag changed to ${isContainer === true ? "container" : "work ticket"}`);
          if (isContainer === true) checkAutoSubmit(task);
          return enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!);
        }
        const creator = get<{ actor: string }>("SELECT actor FROM activity WHERE room = ? AND task = ? AND kind = 'task_created' ORDER BY id LIMIT 1", room, task);
        if (currentTask?.archived || !((currentTask?.status === "open" && !currentTask.owner && creator?.actor === actor) || (currentTask?.status === "in_progress" && currentTask.owner === actor))) throw new LoungeError("conflict", "Only the author of an open task or the current claimant can edit it");
        if (requestedTags !== undefined && isContainer === undefined && title === undefined && description === undefined && JSON.stringify(existingTags) === JSON.stringify(requestedTags)) {
          return enrichTask(currentTask as Task);
        }
        if (title !== undefined || description !== undefined) {
          run("UPDATE tasks SET title = coalesce(?, title), description = coalesce(?, description) WHERE room = ? AND id = ?", title ?? null, description ?? null, room, task);
          event(room, task, actor, "task_updated", "Task content updated");
        }
        if (requestedTags !== undefined && JSON.stringify(existingTags) !== JSON.stringify(requestedTags)) {
          setTags(task, requestedTags);
          event(room, task, actor, "task_tags_changed", requestedTags.join(", "));
        }
        return enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!);
      }
      case "task_archive": {
        const descendants = descendantsOf(task);
        const busy = descendants.filter(d => ["in_progress", "review"].includes(d.status));
        if (busy.length) {
          throw new LoungeError("invalid_request", `Cannot archive ${task}: ${busy.length} descendant(s) in progress or review: ${busy.map(d => `${d.id} ${d.title}`).join(", ")}`);
        }
        const result = run("UPDATE tasks SET archived = 1 WHERE room = ? AND id = ? AND archived = 0", room, task);
        if (!result.changes) throw new LoungeError("conflict", "The task is already archived");
        for (const descendant of descendants) {
          run("UPDATE tasks SET archived = 1 WHERE room = ? AND id = ? AND archived = 0", room, descendant.id);
        }
        event(room, task, actor, "task_archived", descendants.length ? `Archived ${descendants.length} descendant(s)` : null);
        return enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!);
      }
      case "task_restore": {
        const result = run("UPDATE tasks SET archived = 0 WHERE room = ? AND id = ? AND archived = 1", room, task);
        if (!result.changes) throw new LoungeError("conflict", "The task is not archived");
        for (const descendant of descendantsOf(task)) {
          run("UPDATE tasks SET archived = 0 WHERE room = ? AND id = ? AND archived = 1", room, descendant.id);
        }
        event(room, task, actor, "task_restored", null);
        for (const restored of [...descendantsOf(task).reverse(), get<Task>("SELECT * FROM tasks WHERE id = ?", task)!]) {
          if (restored.is_container) checkAutoSubmit(restored.id);
        }
        if (currentTask?.parent_id && taskById(currentTask.parent_id)?.is_container) checkAutoSubmit(currentTask.parent_id);
        return enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!);
      }
      case "task_delete": {
        const kids = childrenOf(task);
        if (kids.length) {
          throw new LoungeError("invalid_request", `Cannot delete ${task}: it has ${kids.length} child(ren): ${kids.map(k => `${k.id} ${k.title}`).join(", ")}. Delete or move the children first.`);
        }
        const oldParent = currentTask?.parent_id ?? null;
        run("UPDATE activity SET task = NULL WHERE room = ? AND task = ?", room, task);
        const result = run("DELETE FROM tasks WHERE room = ? AND id = ?", room, task);
        if (!result.changes) throw new LoungeError("not_found", `Task ${task} was not found in ${room}`);
        event(room, null, actor, "task_deleted", currentTask?.title ?? null);
        if (oldParent) checkAutoSubmit(oldParent);
        return { room, task, deleted: true };
      }
      case "task_move": {
        // Locally, only a parent move is available; projects are hosted-only.
        if ((a as Record<string, unknown>).project !== undefined) {
          throw new LoungeError("invalid_request", "Projects are available on hosted Lounge");
        }
        if (currentTask?.archived) throw new LoungeError("conflict", "The task is archived");
        const hasParent = Object.hasOwn(a, "parent");
        if (!hasParent) throw new LoungeError("invalid_request", "Supply --parent to move a task locally");
        const rawParent = (a as Record<string, unknown>).parent;
        const newParentId = rawParent === null || rawParent === "null" || rawParent === "root" ? null : rawParent as string;
        const oldParentId = currentTask?.parent_id ?? null;
        if (newParentId !== oldParentId) {
          validateParent(newParentId, task);
        }
        run("UPDATE tasks SET parent_id = ? WHERE room = ? AND id = ? AND archived = 0", newParentId, room, task);
        event(room, task, actor, "task_parent_changed", `Parent changed from ${oldParentId ?? "root"} to ${newParentId ?? "root"}`);
        if (oldParentId && oldParentId !== newParentId) checkAutoSubmit(oldParentId);
        if (newParentId !== oldParentId) {
          // Moving a child under a complete or in-review parent reopens that
          // parent and every ancestor, as adding a child does.
          reopenAncestors(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!, task, "gained a child");
          if (newParentId && taskById(newParentId)?.is_container) checkAutoSubmit(newParentId);
        }
        return { ...enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!), room, task, project: null };
      }
      case "task_log":
        {
          const logged = event(room, task, actor, "task_note", message);
          if (currentTask?.owner === actor) run("UPDATE tasks SET last_activity_at = ? WHERE id = ? AND owner = ?", logged.created_at, task, actor);
          return logged;
        }
      case "task_review": {
        const submission = get<{ id: number; actor: string }>("SELECT id, actor FROM activity WHERE room = ? AND task = ? AND kind = 'task_review' ORDER BY id DESC LIMIT 1", room, task);
        if (a.decision === "approve" || currentTask?.is_container) {
          // A child may have become open or archived after submission (for
          // example archived while the parent waited in review). Approval is
          // what marks the parent complete, so re-check here, not only at
          // submission: a parent with a non-complete child cannot be approved.
          const rollups = rollupTasks(roomTree());
          const blocking = childrenOf(task).filter(k => rollups.get(k.id)?.effectiveStatus !== "complete" || k.archived);
          if (blocking.length) {
            throw new LoungeError("invalid_request", `Parent ${task} has ${blocking.length} open or archived child(ren): ${blocking.map(k => `${k.id} ${k.title}`).join(", ")}`);
          }
        }
        if (currentTask?.status !== "review" || !submission || String(submission.id) !== a.submission) throw new LoungeError("conflict", "Submission changed; reload the task");
        if (submission.actor === actor) throw new LoungeError("forbidden", "Another participant must review this submission");
        const result = run("UPDATE tasks SET status = ? WHERE room = ? AND id = ? AND status = 'review' AND archived = 0", a.decision === "approve" ? "complete" : "open", room, task);
        if (!result.changes) throw new LoungeError("conflict", "Task is unavailable for review");
        event(room, task, actor, a.decision === "approve" ? "task_complete" : "task_changes_requested", message);
        const reviewed = get<Task>("SELECT * FROM tasks WHERE id = ?", task)!;
        if (a.decision === "approve") {
          checkAutoSubmit(reviewed.parent_id ?? null);
        } else {
          reopenAncestors(reviewed, task);
        }
        return enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!);
      }
      case "task_unblock": {
        if (currentTask?.is_container) throw new LoungeError("invalid_request", "Container status comes from its children. Change an individual child instead.");
        const result = run("UPDATE tasks SET status = 'open', owner = NULL WHERE room = ? AND id = ? AND status = 'blocked' AND owner IS NULL AND archived = 0", room, task);
        if (!result.changes) throw new LoungeError("conflict", "Only an unarchived blocked task can be unblocked");
        event(room, task, actor, "task_unblocked", message);
        return enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!);
      }
      case "task_claim": {
        if (currentTask?.is_container) throw new LoungeError("invalid_request", "Container status comes from its children. Claim an individual child instead.");
        const claimedAt = new Date().toISOString();
        const result = run("UPDATE tasks SET owner = ?, status = 'in_progress', claimed_at = ?, last_activity_at = ? WHERE id = ? AND owner IS NULL AND status = 'open' AND archived = 0 AND is_container = 0", actor, claimedAt, claimedAt, task);
        if (!result.changes) throw new LoungeError("conflict", "Task is already claimed or complete");
        event(room, task, actor, "task_claimed");
        return { ...enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!),
          room_context: { goal: currentRoom.goal, context: currentRoom.context } };
      }
      case "task_takeover": {
        if (currentTask?.is_container) throw new LoungeError("invalid_request", "Container status comes from its children. Claim an individual child instead.");
        if (!message?.trim()) throw new LoungeError("invalid_request", "Taking over a stale task requires a handoff note with the current branch, worktree, PR state, and takeover plan");
        if (!currentTask?.owner) throw new LoungeError("conflict", "Task is not currently claimed");
        if (currentTask.owner === actor) throw new LoungeError("conflict", "A task must be taken over by another participant");
        const staleAt = currentTask.last_activity_at ?? currentTask.claimed_at;
        if (!staleAt || Date.now() - Date.parse(staleAt) < staleClaimTimeoutMs) throw new LoungeError("conflict", "Task claim is still active");
        const claimedAt = new Date().toISOString();
        const result = run("UPDATE tasks SET owner = ?, status = 'in_progress', claimed_at = ?, last_activity_at = ? WHERE id = ? AND owner = ? AND status = 'in_progress' AND archived = 0", actor, claimedAt, claimedAt, task, currentTask.owner);
        if (!result.changes) throw new LoungeError("conflict", "Task claim changed; retry after reloading");
        event(room, task, actor, "task_taken_over", message);
        return { ...enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!), room_context: { goal: currentRoom.goal, context: currentRoom.context } };
      }
      case "task_release":
      case "task_status": {
        if (method === "task_status" && currentTask?.is_container) throw new LoungeError("invalid_request", "Container status comes from its children. Change an individual child instead.");
        // Reopening a complete ticket: locally, any member may do it, since
        // the local store has no roles. Only from complete back to open.
        const reopening = method === "task_status" && status === "open" && currentTask?.status === "complete";
        if (reopening) {
          run("UPDATE tasks SET status = 'open', owner = NULL WHERE id = ? AND status = 'complete'", task);
          event(room, task, actor, "task_reopened", message ?? "Reopened");
          reopenAncestors(currentTask, task);
          break;
        }
        if (currentTask?.owner !== actor) throw new LoungeError("conflict", "You must own the task");
        if (currentTask.archived) throw new LoungeError("conflict", "Restore the task before changing its status");
        if (status === "complete") throw new LoungeError("forbidden", "Another participant must review the submission");
        if (status === "blocked" && !message?.trim()) throw new LoungeError("invalid_request", "Blocking requires a reason and next action");
        if (status === "review" && !message?.trim()) throw new LoungeError("invalid_request", "Submitting for review requires a summary and validation evidence");
        if (status === "open") throw new LoungeError("invalid_request", "Only a complete task can be reopened");
        if (status === "review" && currentTask) {
          const rollups = rollupTasks(roomTree());
          const blocking = childrenOf(task).filter(k => rollups.get(k.id)?.effectiveStatus !== "complete" || k.archived);
          if (blocking.length) {
            throw new LoungeError("invalid_request", `Parent ${task} has ${blocking.length} open or archived child(ren): ${blocking.map(k => `${k.id} ${k.title}`).join(", ")}`);
          }
        }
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
    return enrichTask(get<Task>("SELECT * FROM tasks WHERE id = ?", task)!);
  }

  return { execute: db.transaction(execute).immediate, close: () => db.close() };
}
