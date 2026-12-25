import { verifyBrowserOAuth } from "./browser-oauth";
import { verifyChatgptSurface } from "./chatgpt-surface";
import { verifyWebRooms, verifySameEmailMerge } from "./web-rooms";
import { verifyRoomRoles } from "./roles";
import { verifyBoardRollup } from "./board-rollup-e2e";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";

const dir = mkdtempSync("/tmp/lounge-d1-test-");
const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const port = socket.port;
socket.stop(true);
const url = `http://127.0.0.1:${port}`;
const token = crypto.randomUUID();
const wrangler = ["npx", "--yes", "wrangler@4.170.0"];
const cwd = "apps/cloudflare";
const localEnv = { ...process.env, WRANGLER_SEND_METRICS: "false" };

async function checked(argv: string[], options: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  const child = Bun.spawn(argv, { ...options, stdout: "inherit", stderr: "inherit" });
  const exit = await child.exited;
  if (exit !== 0) throw new Error(`Command failed with exit ${exit}: ${argv[0]} ${argv[1]}`);
}

function start(github = false, browser = false) {
  return spawn(wrangler[0], [...wrangler.slice(1), "dev", "--config", "wrangler.jsonc", ...(browser ? ["../../test/fixtures/oauth-worker.ts"] : []), "--ip", "127.0.0.1", "--port", String(port),
    "--persist-to", dir, "--var", `LOUNGE_TOKEN:${token}`,
    ...(github ? ["--var", "GITHUB_CLIENT_ID:integration-app"] : []),
    ...(browser ? ["--var", "GITHUB_CLIENT_SECRET:test-secret", "--var", "GOOGLE_CLIENT_ID:integration-google",
      "--var", "GOOGLE_CLIENT_SECRET:test-google-secret", "--var", "ACCOUNT_LINK_EMAIL_HMAC_KEY:test-only-account-email-key",
      "--var", `MCP_OAUTH_ORIGIN:${url}`] : [])], {
    cwd, env: localEnv, detached: true, stdio: browser ? ["ignore", "ignore", "inherit"] : "ignore",
  });
}

async function ready(worker: ReturnType<typeof start>, credential: string | null = token) {
  for (let i = 0; i < 100; i++) {
    if (worker.exitCode !== null || !worker.pid) break;
    try {
      if (credential === null) {
        const home = await fetch(url, { signal: AbortSignal.timeout(1000) });
        if (home.ok && (await home.text()).includes("Connect with your browser")) return;
        await Bun.sleep(250);
        continue;
      }
      const res = await fetch(`${url}/v1/operations`, {
        method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
        body: JSON.stringify({ method: "ping", args: {} }), signal: AbortSignal.timeout(1000),
      });
      if (res.ok && (await res.json()).result?.backend === "cloudflare-d1") return;
    } catch {
      // The socket may not be accepting requests yet.
    }
    await Bun.sleep(250);
  }
  throw new Error("Wrangler did not start a local D1-backed Worker");
}

async function stop(worker: ReturnType<typeof start>) {
  if (!worker.pid || worker.exitCode !== null || worker.signalCode !== null) return;
  const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
  const signal = Bun.spawnSync(["/bin/kill", "-TERM", "--", String(-worker.pid)]);
  if (signal.exitCode !== 0 && worker.exitCode === null && worker.signalCode === null) {
    throw new Error("Could not stop the Wrangler process group");
  }
  await exited;
}

async function rooms() {
  const res = await fetch(`${url}/v1/operations`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ method: "room_list", args: { all: true } }),
  });
  const body = await res.json();
  if (!res.ok || !Array.isArray(body.result?.rooms)) throw new Error("Could not read D1 rooms");
  return body.result.rooms.map(room => room.id).sort();
}

let worker: ReturnType<typeof start> | undefined;
try {
  await checked([...wrangler, "d1", "migrations", "apply", "lounge-prototype", "--local", "--persist-to", dir], {
    cwd, env: localEnv,
  });
  worker = start();
  await ready(worker);
  await checked([process.execPath, "test"], {
    env: { ...process.env, LOUNGE_TEST_CLOUDFLARE_URL: url, LOUNGE_TEST_CLOUDFLARE_TOKEN: token },
  });
  const before = await rooms();
  await stop(worker);
  worker = start();
  await ready(worker);
  const after = await rooms();
  if (before.length < 3 || JSON.stringify(after) !== JSON.stringify(before)) {
    throw new Error("D1 room state did not persist across a Worker restart");
  }
  console.log(`D1 preserved ${after.length} rooms across a Worker restart`);

  // Seed only a hash to exercise the real D1 binding without a live GitHub approval.
  await stop(worker);
  const githubToken = "lounge_" + crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const digest = new Bun.CryptoHasher("sha256").update(githubToken).digest("hex");
  const expires = Math.floor(Date.now() / 1000) + 60;
  await checked([...wrangler, "d1", "execute", "lounge-prototype", "--local", "--persist-to", dir, "--command",
    `INSERT INTO lounge_tokens VALUES ('${digest}', '101', 'd1-test', 'github:101:mcp', ${expires})`], { cwd, env: localEnv });
  worker = start(true);
  await ready(worker, githubToken);
  const authRequest = (path: string, credential: string) => fetch(url + path, {
    method: "POST", headers: { Authorization: `Bearer ${credential}` },
  });
  const identity = await (await authRequest("/v1/auth/whoami", githubToken)).json();
  if (identity.result?.actor !== "github:101:mcp") throw new Error("D1 could not resolve the token's identity");
  if ((await authRequest("/v1/auth/whoami", token)).status !== 401) throw new Error("Demo token worked in GitHub mode");
  const api = (method: string, args: object) => fetch(url + "/v1/operations", {
    method: "POST", headers: { Authorization: `Bearer ${githubToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ method, args }),
  });
  const created = await api("room_create", { room: "directory-test", name: "Directory test", goal: "Private working goal", "product-requirement": "Build the change together in one room", "expected-output": "A reviewed pull request merged to main", background: "The team needs one shared place", "out-of-scope": "none", "done-looks-like": "The change is merged and the room agrees" });
  if (!created.ok) throw new Error("Could not create a private D1 room");
  const owned = await (await api("room_list", {})).json();
  if (!owned.result.rooms.some(room => room.id === "directory-test" && room.access === "owner")) {
    throw new Error("D1 did not grant the creator room membership");
  }
  const directory = async () => (await (await fetch(url + "/v1/public/rooms")).json()).rooms;
  if ((await directory()).some(room => room.id === "directory-test")) throw new Error("A private room appeared in the directory");
  const updated = await api("room_update", { room: "directory-test", visibility: "public", "public-description": "Public summary" });
  if (!updated.ok) throw new Error("Could not publish the D1 room");
  const listed = (await directory()).find(room => room.id === "directory-test");
  if (listed?.description !== "Public summary" || Object.hasOwn(listed, "goal")) throw new Error("The directory exposed unexpected fields");

  // A signed-in visitor resolves a public room by name; a private room's
  // name stays unreachable without membership.
  const visitorToken = "lounge_" + crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const visitorDigest = new Bun.CryptoHasher("sha256").update(visitorToken).digest("hex");
  const visitorExpires = Math.floor(Date.now() / 1000) + 600;
  await checked([...wrangler, "d1", "execute", "lounge-prototype", "--local", "--persist-to", dir, "--command",
    `INSERT INTO lounge_tokens VALUES ('${visitorDigest}', '202', 'd1-visitor', 'github:202:api', ${visitorExpires})`], { cwd, env: localEnv });
  const visitorApi = (method: string, args: object) => fetch(url + "/v1/operations", {
    method: "POST", headers: { Authorization: `Bearer ${visitorToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ method, args }),
  });
  const publicByName = await (await visitorApi("room_show", { room: "Directory test" })).json();
  if (!publicByName.ok || publicByName.result?.id !== "directory-test") {
    throw new Error("A signed-in visitor could not resolve a public room by name");
  }
  const privateByName = await (await visitorApi("room_show", { room: "Integration smoke test" })).json();
  if (privateByName.ok) throw new Error("A visitor resolved a private room by name");

  if (!(await authRequest("/v1/auth/revoke", githubToken)).ok) throw new Error("Could not revoke the D1 token");
  if ((await authRequest("/v1/auth/whoami", githubToken)).status !== 401) throw new Error("Revoked D1 token still worked");
  console.log("D1 resolved and revoked an individual token and rejected the demo token in GitHub mode");
  await stop(worker);
  await checked([...wrangler, "d1", "execute", "lounge-prototype", "--local", "--persist-to", dir, "--command", `
    INSERT INTO rooms (id, name, goal, context, status, visibility) VALUES
      ('web-owned', 'Owned room', 'Get the build ready', 'Product requirement: Ship a verified release build. Expected output: A release checklist with every check signed off, filed in the room. Background: The team ships monthly. Out of scope: none. Done looks like: Every check on the list is signed off.', 'active', 'private'),
      ('web-member', 'Joined room', 'Review the guide', '', 'active', 'public'),
      ('web-closed', 'Closed workshop', 'Review the last release', '', 'closed', 'public'),
      ('web-invited', 'Invited room', 'Private goal', 'Product requirement: Draft the first version of the guide. Expected output: A draft guide, posted in the room journal. Background: none. Out of scope: Publishing the guide. Done looks like: The draft is posted and reviewed.', 'active', 'private'),
      ('web-unrelated', 'Unrelated room', 'Private goal', '', 'active', 'private');
    INSERT INTO room_access (room, github_id, role, grants, mod_rank) VALUES
      ('web-owned','501','owner',NULL,0), ('web-member','501','member','content',1),
      ('web-closed','501','owner',NULL,0), ('web-invited','501','invited',NULL,NULL);
    INSERT INTO tasks (id, room, title, description, status)
      VALUES ('web-task', 'web-owned', 'Confirm <release>', 'Verify the release build', 'in_progress'),
      ('web-open-task', 'web-invited', 'Pick a first task', 'A first task to claim', 'open'),
        ('web-complete', 'web-owned', 'Release the pilot', 'Ship the pilot to production', 'complete');
    INSERT INTO room_projects (id, room, name, status) VALUES
      ('web-archived-project', 'web-owned', 'Archived work', 'archived');
    INSERT INTO web_sessions (token_hash, github_id, github_login, expires_at) VALUES
      ('${new Bun.CryptoHasher("sha256").update("b".repeat(64)).digest("hex")}', '504', 'web-visitor', unixepoch() + 3600),
      ('${new Bun.CryptoHasher("sha256").update("c".repeat(64)).digest("hex")}', '503', 'pending-invitee', unixepoch() + 3600),
      ('${new Bun.CryptoHasher("sha256").update("d".repeat(64)).digest("hex")}', '506', 'second-invitee', unixepoch() + 3600),
      ('${new Bun.CryptoHasher("sha256").update("e".repeat(64)).digest("hex")}', '510', 'banned-visitor', unixepoch() + 3600);
    INSERT INTO room_access (room, github_id, github_login, role) VALUES
      ('web-owned','502','teammate','member'), ('web-owned','503','pending-invitee','invited'),
      ('web-owned','506','second-invitee','invited'), ('web-owned','510','banned-visitor','banned'),
      ('web-member','505','joined-room-invitee','invited');
    INSERT INTO room_invite_links (id, room, token_hash, created_by, created_at, expires_at) VALUES
      ('00000000-0000-4000-8000-000000000001', 'web-owned', '${new Bun.CryptoHasher("sha256").update("E".repeat(43)).digest("hex")}', '501', unixepoch() - 7200, unixepoch() - 3600),
      ('00000000-0000-4000-8000-000000000002', 'web-owned', '${new Bun.CryptoHasher("sha256").update("R".repeat(43)).digest("hex")}', '501', unixepoch() - 7200, unixepoch() + 3600);
    UPDATE room_invite_links SET revoked_at = unixepoch() - 1800, revoked_by = '501'
      WHERE id = '00000000-0000-4000-8000-000000000002';
    WITH RECURSIVE old_events(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM old_events WHERE n < 31)
    INSERT INTO activity (room, actor, kind, message)
      SELECT 'web-closed', 'legacy-agent', 'room_note', 'Archived entry ' || n FROM old_events;
    INSERT INTO activity (room, actor, kind, message) VALUES ('web-owned', 'seed-agent', 'room_note',
      'Pilot rollout decision recorded in the room journal. The board stays the source of truth for task status, the knowledge base carries the deployment runbook, and long room notes collapse into expandable cards so the timeline stays scannable. Expand a card to read the full note exactly as it was posted, including line breaks and every detail of the original entry.');
    INSERT INTO activity (room, task, actor, kind, message) VALUES
      ('web-owned', 'web-task', 'seed-agent', 'task_claimed', NULL),
      ('web-owned', 'web-task', 'seed-agent', 'task_changes_requested', 'Needs rework'),
      ('web-owned', 'web-complete', 'seed-agent', 'task_claimed', NULL),
      ('web-owned', 'web-complete', 'seed-agent', 'task_complete', 'Accepted');
  `], { cwd, env: localEnv });
  const randomHex = () => crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const rollupA = { token: `lounge_${randomHex()}`, session: randomHex() };
  const rollupB = { token: `lounge_${randomHex()}`, session: randomHex() };
  const fixtureHash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
  await checked([...wrangler, "d1", "execute", "lounge-prototype", "--local", "--persist-to", dir, "--command", `
    INSERT INTO rooms (id,name,goal,product_requirement,expected_output,background,out_of_scope,done_looks_like,status,visibility)
    VALUES ('board-rollup-fixture','Board verification','Verify child review and parent roll-up',
      'Show nested work and reviews in the correct lanes','Full parent-child board flow validated','Isolated fixture','none','All checks pass','active','private');
    INSERT INTO rooms (id,name,goal,visibility) VALUES ('merge-pending','Merge pending','Verify pending access','private');
    INSERT INTO accounts (id,login,created_at,username) VALUES ('8500','merge-github',unixepoch(),'legacyname');
    INSERT INTO account_identities (provider,subject,account_id) VALUES ('github','8500','8500');
    INSERT INTO room_access (room,github_id,github_login,role) VALUES
      ('web-unrelated','8500','merge-github','owner'), ('merge-pending','8500','merge-github','invited');
    INSERT INTO members (room,actor,name) VALUES ('web-unrelated','github:8500:agent','Merge agent');
    INSERT INTO tasks (id,room,title,description,status,owner) VALUES ('merge-task','web-unrelated','Preserved claim','','in_progress','github:8500:agent');
    INSERT INTO activity (room,actor,kind,message) VALUES ('web-unrelated','github:8500:agent','room_note','Preserved merge journal');
    INSERT INTO room_access (room,github_id,github_login,role) VALUES
      ('board-rollup-fixture','801','rollup-agent-a','owner'), ('board-rollup-fixture','802','rollup-agent-b','member');
    INSERT INTO lounge_tokens (token_hash,github_id,github_login,actor,expires_at) VALUES
      ('${fixtureHash(rollupA.token)}','801','rollup-agent-a','github:801:mcp',unixepoch()+3600),
      ('${fixtureHash(rollupB.token)}','802','rollup-agent-b','github:802:mcp',unixepoch()+3600);
    INSERT INTO web_sessions (token_hash,github_id,github_login,expires_at) VALUES
      ('${fixtureHash(rollupA.session)}','801','rollup-agent-a',unixepoch()+3600),
      ('${fixtureHash(rollupB.session)}','802','rollup-agent-b',unixepoch()+3600);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10)
    INSERT INTO tasks (id,room,title,description,is_container)
    SELECT 'bulk-parent-'||i, 'board-rollup-fixture', 'Bulk parent '||i, '', 1 FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50)
    INSERT INTO tasks (id,room,title,description,parent_id)
    SELECT 'bulk-child-'||i, 'board-rollup-fixture', 'Bulk child '||i, '', 'bulk-parent-'||((i-1)/5+1) FROM n;
  `], { cwd, env: localEnv });
  worker = start(true, true);
  await ready(worker, null);
  await verifyBrowserOAuth(url);
  await verifyWebRooms(url);
  await verifySameEmailMerge(url);
  await verifyBoardRollup(url, rollupA, rollupB, process.env.LOUNGE_BOARD_CAPTURE_DIR);
  await verifyChatgptSurface(url);

  await stop(worker);
  const roleToken = () => "lounge_" + crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const rolesTokens = { owner: roleToken(), full: roleToken(), content: roleToken(), settings: roleToken(), members: roleToken(), member: roleToken(), joiner: roleToken(), google: roleToken() };
  const tokenDigest = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");
  const rolesExpiry = Math.floor(Date.now() / 1000) + 600;
  await checked([...wrangler, "d1", "execute", "lounge-prototype", "--local", "--persist-to", dir, "--command", `
    INSERT INTO rooms (id, name, goal, context, status, visibility) VALUES
      ('roles-test', 'Roles test', 'Verify room roles', 'Product requirement: Verify room roles in the test room. Expected output: A verified roles matrix. Background: The roles test fixture. Out of scope: none. Done looks like: Every grant and hierarchy check passes.', 'active', 'private');
    INSERT INTO room_access (room, github_id, role, grants, mod_rank, github_login) VALUES
      ('roles-test','101','owner',NULL,0,'room-owner'),
      ('roles-test','601','member','content,members,settings',1,'mod-full'),
      ('roles-test','602','member','content',2,'mod-content'),
      ('roles-test','606','member','settings',3,'mod-settings'),
      ('roles-test','607','member','members',4,'mod-members'),
      ('roles-test','603','member',NULL,NULL,'plain-member'),
      ('roles-test','604','banned',NULL,NULL,'banned-user'),
      ('roles-test','google:9001','member',NULL,NULL,'google-member');
    INSERT INTO lounge_tokens (token_hash, github_id, github_login, actor, expires_at) VALUES
      ('${tokenDigest(rolesTokens.owner)}','101','room-owner','github:101:api',${rolesExpiry}),
      ('${tokenDigest(rolesTokens.full)}','601','mod-full','github:601:api',${rolesExpiry}),
      ('${tokenDigest(rolesTokens.content)}','602','mod-content','github:602:api',${rolesExpiry}),
      ('${tokenDigest(rolesTokens.settings)}','606','mod-settings','github:606:api',${rolesExpiry}),
      ('${tokenDigest(rolesTokens.members)}','607','mod-members','github:607:api',${rolesExpiry}),
      ('${tokenDigest(rolesTokens.member)}','603','plain-member','github:603:api',${rolesExpiry}),
      ('${tokenDigest(rolesTokens.joiner)}','605','self-joiner','github:605:api',${rolesExpiry}),
      ('${tokenDigest(rolesTokens.google)}','google:9001','google-member','google:9001:api',${rolesExpiry});
  `], { cwd, env: localEnv });
  worker = start(true);
  await ready(worker, rolesTokens.owner);
  await verifyRoomRoles(url, rolesTokens);
  console.log("Room roles: moderator grants, hierarchy, bans, and content moderation verified against D1");
} finally {
  if (worker) await stop(worker);
  rmSync(dir, { recursive: true, force: true });
}
