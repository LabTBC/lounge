import { LoungeError, validate } from "../../packages/protocol";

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

type Account = { githubId: string };
type GitHubUser = { id: string; login: string };
export type PublicRoom = { id: string; name: string; description: string };
export type MemberRoom = { id: string; name: string; goal: string; status: string; visibility: string; role: string };
export type RoomTask = { title: string; description: string; status: string; owner: string | null };

const joinedRooms = `FROM rooms r JOIN room_access a ON a.room = r.id
  WHERE a.github_id = ? AND a.role IN ('owner', 'member')`;
const memberFields = "r.id, r.name, r.goal, r.status, r.visibility, a.role";

export async function memberRooms(db: D1, githubId: string): Promise<MemberRoom[]> {
  const { results } = await db.prepare(`SELECT ${memberFields} ${joinedRooms}
    ORDER BY r.status = 'active' DESC, r.name COLLATE NOCASE, r.id`).bind(githubId).all();
  return results as MemberRoom[];
}

export async function memberRoomTasks(db: D1, githubId: string, roomId: string) {
  const [room, tasks] = await db.batch([
    db.prepare(`SELECT ${memberFields} ${joinedRooms} AND r.id = ?`).bind(githubId, roomId),
    db.prepare(`SELECT title, description, status, owner FROM tasks WHERE room IN (
      SELECT r.id ${joinedRooms} AND r.id = ?
    ) ORDER BY rowid`).bind(githubId, roomId),
  ]);
  const details = room.results[0] as MemberRoom | undefined;
  return details ? { room: details, tasks: tasks.results as RoomTask[] } : null;
}

export async function publicRooms(db: D1, order: "id" | "recent" = "id"): Promise<PublicRoom[]> {
  const ranking = order === "recent"
    ? `ORDER BY (SELECT id FROM activity WHERE room = r.id ORDER BY id DESC LIMIT 1) DESC, r.id LIMIT 10`
    : "ORDER BY r.id LIMIT 100";
  const { results } = await db.prepare(`SELECT r.id, r.name, r.public_description AS description FROM rooms r
    WHERE r.visibility = 'public' AND r.status = 'active' ${ranking}`).all();
  return results as PublicRoom[];
}

export async function execute(
  db: D1, method: string, input: unknown, account?: Account,
  findGitHubUser?: (username: string) => Promise<GitHubUser>,
) {
  if (method === "ping") return { backend: "cloudflare-d1", prototype: true };
  const a = validate(method, input);
  const { room, actor, title, description, task, message, context, name, goal, status } = a;
  const visibility = a.visibility;
  const publicDescription = a["public-description"];
  const sql = (query: string, ...args: Value[]) => db.prepare(query).bind(...args);
  const all = async (query: string, ...args: Value[]) => (await sql(query, ...args).all()).results;
  const roomRow = () => sql("SELECT * FROM rooms WHERE id = ?", room).first();
  const taskRow = () => sql("SELECT * FROM tasks WHERE room = ? AND id = ?", room, task).first();
  const memberRow = () => sql("SELECT room, actor, name FROM members WHERE room = ? AND actor = ?", room, actor).first();
  const conflict = (message: string) => new LoungeError("conflict", message);
  const missing = (message: string) => new LoungeError("not_found", message);
  const active = "EXISTS (SELECT 1 FROM rooms WHERE id = ? AND status = 'active')";
  const member = "EXISTS (SELECT 1 FROM members WHERE room = ? AND actor = ?)";
  const eventSql = (kind: string, id: string | null, note: string | null) => sql(
    "INSERT INTO activity (room, task, actor, kind, message) SELECT ?, ?, ?, ?, ? WHERE changes() > 0 RETURNING *",
    room, id, actor, kind, note,
  );

  if (method === "room_list") {
    if (!account) {
      return all("SELECT id, name, goal, status FROM rooms WHERE status = 'active' OR ? ORDER BY id", a.all === true ? 1 : 0);
    }
    return all(`SELECT r.id, r.name, r.status, r.visibility, r.public_description, coalesce(ra.role, 'visitor') AS access,
      CASE WHEN ra.role IN ('owner','member') THEN r.goal END AS goal
      FROM rooms r LEFT JOIN room_access ra ON ra.room = r.id AND ra.github_id = ?
      WHERE (r.visibility = 'public' AND r.status = 'active') OR
        (ra.role IS NOT NULL AND (r.status = 'active' OR ?))
      ORDER BY r.id`, account.githubId, a.all === true ? 1 : 0);
  }
  if (method === "room_create") {
    const insert = sql(`INSERT INTO rooms (id, name, goal, context, visibility, public_description)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING *`,
      room, name, goal, context ?? "", visibility ?? "private", publicDescription ?? "");
    const created = account
      ? (await db.batch([
          insert,
          sql("INSERT INTO room_access (room, github_id, role) SELECT ?, ?, 'owner' WHERE changes() > 0",
            room, account.githubId),
        ]))[0].results[0]
      : await insert.first();
    if (!created) throw conflict("Room ID is unavailable");
    return created;
  }
  const currentRoom = await roomRow();
  if (!currentRoom) throw missing(`Room ${room} was not found`);
  const access = account ? (await sql("SELECT role FROM room_access WHERE room = ? AND github_id = ?", room, account.githubId).first())?.role : "owner";
  const admitted = access === "owner" || access === "member";
  const publiclyListed = currentRoom.visibility === "public" && currentRoom.status === "active";
  if (!admitted) {
    if (access !== "invited" && !publiclyListed) throw missing(`Room ${room} was not found`);
    if (method === "room_show") {
      const { id, name, status, visibility, public_description } = currentRoom;
      return { id, name, status, visibility, public_description, access: access ?? "visitor" };
    }
    if (method !== "room_join" || access !== "invited") {
      throw new LoungeError("membership_required", "You need a room invitation and must join before accessing its work");
    }
  }
  if (method === "room_invite") {
    if (!account || !findGitHubUser) throw new LoungeError("invalid_request", "Invitations require hosted GitHub sign-in");
    if (currentRoom.status !== "active") throw conflict(`Room ${room} is closed`);
    const invitee = await findGitHubUser(a.github);
    await sql(`INSERT INTO room_access (room, github_id, role) SELECT ?, ?, 'invited' WHERE ${active}
      ON CONFLICT(room, github_id) DO NOTHING`, room, invitee.id, room).all();
    const invited = await sql("SELECT role FROM room_access WHERE room = ? AND github_id = ?", room, invitee.id).first();
    if (!invited) throw conflict(`Room ${room} is closed`);
    return { room, github: invitee.login, access: invited.role };
  }
  const currentTask = task ? await taskRow() : null;
  if (task && !currentTask) throw missing(`Task ${task} was not found in ${room}`);
  switch (method) {
    case "room_show": {
      const [members, recent] = await db.batch([
        sql("SELECT actor, name FROM members WHERE room = ? ORDER BY actor", room),
        sql("SELECT * FROM (SELECT * FROM activity WHERE room = ? ORDER BY id DESC LIMIT 20) ORDER BY id", room),
      ]);
      return { ...currentRoom, members: members.results, recent_activity: recent.results };
    }
    case "room_journal":
      return all("SELECT * FROM activity WHERE room = ? ORDER BY id", room);
    case "task_list":
      return all("SELECT * FROM tasks WHERE room = ? ORDER BY rowid", room);
    case "task_show":
      return { ...currentTask, activity: await all("SELECT * FROM activity WHERE task = ? ORDER BY id", task) };
    case "room_update": {
      if (access !== "owner") throw new LoungeError("forbidden", "Only the room creator can update room settings");
      if ([name, goal, context, status, visibility, publicDescription].every(value => value === undefined)) {
        throw new LoungeError("invalid_request", "Supply a room field to update");
      }
      const updated = await sql(`UPDATE rooms SET name = coalesce(?, name), goal = coalesce(?, goal),
        context = coalesce(?, context), status = coalesce(?, status),
        visibility = coalesce(?, visibility), public_description = coalesce(?, public_description)
        WHERE id = ? AND (? IS NOT 'closed' OR NOT EXISTS
          (SELECT 1 FROM tasks WHERE room = rooms.id AND owner IS NOT NULL)) RETURNING *`,
        name ?? null, goal ?? null, context ?? null, status ?? null, visibility ?? null,
        publicDescription ?? null, room, status ?? null,
      ).first();
      if (!updated) throw conflict("Release or complete all claimed tasks before closing the room");
      return updated;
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
    const statements = [
      sql(`INSERT INTO members (room, actor, name) SELECT ?, ?, ? WHERE ${active}
        ON CONFLICT(room, actor) DO NOTHING`, room, actor, name ?? actor, room),
      eventSql("room_joined", null, null),
      sql(`UPDATE members SET name = ? WHERE room = ? AND actor = ? AND ? IS NOT NULL AND ${active}`,
        name ?? null, room, actor, name ?? null, room),
      sql(`SELECT * FROM members WHERE room = ? AND actor = ? AND ${active}`, room, actor, room),
    ];
    if (account && access === "invited") {
      statements.unshift(sql(`UPDATE room_access SET role = 'member'
        WHERE room = ? AND github_id = ? AND role = 'invited' AND ${active}`, room, account.githubId, room));
    }
    const joined = (await db.batch(statements)).at(-1)!;
    if (!joined.results[0]) throw closed();
    return joined.results[0];
  }
  if (!(await memberRow())) throw membershipRequired();

  switch (method) {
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
      const entry = await sql(`INSERT INTO activity (room, task, actor, kind, message)
        SELECT ?, ?, ?, ?, ? WHERE ${active} AND ${member} RETURNING *`,
        room, task ?? null, actor, task ? "task_note" : "room_note", message, room, room, actor).first();
      return entry ?? rejected("Room changed before the log could be written");
    }
    case "task_create": {
      const id = crypto.randomUUID();
      const [created] = await db.batch([
        sql(`INSERT INTO tasks (id, room, title, description)
          SELECT ?, ?, ?, ? WHERE ${active} AND ${member} RETURNING *`, id, room, title, description ?? "", room, room, actor),
        eventSql("task_created", id, title),
      ]);
      return created.results[0] ?? rejected("Room changed before the task could be created");
    }
    case "task_claim": {
      const updated = await sql(`UPDATE tasks SET owner = ?, status = 'in_progress'
        WHERE room = ? AND id = ? AND owner IS NULL AND status IN ('open', 'blocked')
        AND ${active} AND ${member} RETURNING *`, actor, room, task, room, room, actor).first();
      return updated ?? rejected("Task is already claimed or complete");
    }
    case "task_release":
    case "task_status": {
      const release = method === "task_release";
      const [updated] = await db.batch([
        sql(`UPDATE tasks SET status = CASE WHEN ? THEN CASE WHEN status = 'blocked' THEN 'blocked' ELSE 'open' END ELSE ? END,
          owner = CASE WHEN ? THEN NULL ELSE owner END
          WHERE room = ? AND id = ? AND owner = ? AND ${active} RETURNING *`,
          Number(release), status ?? null, Number(release || status === "complete"), room, task, actor, room),
        eventSql(release ? "task_released" : `task_${status}`, task, message ?? null),
      ]);
      return updated.results[0] ?? rejected("You must own the task");
    }
    default:
      throw new LoungeError("invalid_request", "Unknown operation");
  }
}
