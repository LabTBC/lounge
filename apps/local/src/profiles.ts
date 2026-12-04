import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LoungeError } from "../../../packages/protocol";
import { dataDirectory } from "./transport";

const file = join(dataDirectory, "remotes.json");
const invalid = (message: string) => new LoungeError("invalid_request", message);

function read(): Record<string, string> {
  try {
    const existing = JSON.parse(readFileSync(file, "utf8"));
    return Object.assign(Object.create(null), existing);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return Object.create(null);
    throw error;
  }
}

function save(remotes: Record<string, string>) {
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const directory = lstatSync(dataDirectory);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077)) {
    throw invalid("LOUNGE_HOME must be a private directory owned by your user");
  }
  const pending = join(dataDirectory, `remotes-${randomUUID()}.tmp`);
  try {
    writeFileSync(pending, JSON.stringify(remotes, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(pending, file);
  } finally {
    rmSync(pending, { force: true });
  }
}

export function remoteOrigin(input: string) {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw invalid("Supply a valid remote origin");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const secure = url.protocol === "https:" || (url.protocol === "http:" && loopback);
  if (!secure || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw invalid("Supply an HTTPS origin without credentials, a path, or query parameters. HTTP is allowed on loopback.");
  }
  return url.origin;
}

export function remoteCommand(action?: string, name?: string, origin?: string, ...rest: string[]) {
  const remotes = read();
  if (action === "list" && !name) return Object.entries(remotes).map(([name, origin]) => ({ name, origin }));
  if (!name || name === "local" || !/^[a-z][a-z0-9-]{0,63}$/.test(name) || rest.length) {
    throw invalid("Use a profile name with lowercase letters, digits, or hyphens. The local profile is reserved.");
  }
  if (action === "add" && origin) {
    if (Object.hasOwn(remotes, name)) throw new LoungeError("conflict", `Remote profile ${name} already exists`);
    const url = remoteOrigin(origin);
    remotes[name] = url;
    save(remotes);
    return { name, origin: url };
  }
  if (action === "remove" && !origin) {
    if (!Object.hasOwn(remotes, name)) throw new LoungeError("not_found", `Remote profile ${name} does not exist`);
    delete remotes[name];
    save(remotes);
    return { name, removed: true };
  }
  throw invalid("Use remote add NAME ORIGIN, remote list, or remote remove NAME");
}

export function selectProfile(name?: string) {
  if (!name) throw invalid("Supply a profile name");
  if (name === "local") {
    delete process.env.LOUNGE_URL;
    return;
  }
  const url = read()[name];
  if (!url) throw new LoungeError("not_found", `Remote profile ${name} does not exist`);
  process.env.LOUNGE_URL = remoteOrigin(url);
}
