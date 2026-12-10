import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { LoungeError } from "../../../packages/protocol";
import { openStore } from "./store";

export const dataDirectory = resolve(process.env.LOUNGE_HOME || join(homedir(), ".lounge"));
export const socketPath = join(dataDirectory, "lounge.sock");
const databasePath = join(dataDirectory, "lounge.sqlite");
const lockPath = join(dataDirectory, "server.pid");
const maxRequestBytes = 128 * 1024;

export async function serve() {
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const directory = lstatSync(dataDirectory);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077)) {
    throw new LoungeError("unsafe_directory", `Use a private directory owned by your user (mode 0700): ${dataDirectory}`);
  }
  try {
    writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new LoungeError("server_exists", `Server lock exists: ${lockPath}. Run lounge status to check the server.`);
    }
    throw error;
  }
  if (existsSync(socketPath)) {
    unlinkSync(lockPath);
    throw new LoungeError("server_exists", `Socket already exists: ${socketPath}. Run lounge status to check the server.`);
  }

  let store: ReturnType<typeof openStore>;
  let stopping = false;
  const server = createServer(async (req, res) => {
    function send(status: number, body: unknown) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    }

    try {
      if (req.method !== "POST" || req.url !== "/v1/operations") {
        throw new LoungeError("invalid_request", "Expected POST /v1/operations");
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxRequestBytes) {
          send(413, { ok: false, code: "invalid_request", message: "Request is too large" });
          return;
        }
        chunks.push(chunk);
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        throw new LoungeError("invalid_request", "Expected a JSON request");
      }
      if (typeof body?.method !== "string") throw new LoungeError("invalid_request", "Expected an operation name");
      if (stopping) throw new LoungeError("server_stopping", "Lounge is stopping");
      if (body.method === "ping") return send(200, { ok: true, result: { socket: socketPath, database: databasePath } });
      if (body.method === "stop") {
        send(200, { ok: true, result: { stopped: true } });
        stop();
        return;
      }
      send(200, { ok: true, result: store.execute(body.method, body.args) });
    } catch (error) {
      if (error instanceof LoungeError) {
        send(error.code === "conflict" ? 409 : error.code === "not_found" ? 404 : 400, {
          ok: false, code: error.code, message: error.message,
        });
      } else {
        console.error(error);
        send(500, { ok: false, code: "internal_error", message: "Lounge could not complete the operation" });
      }
    }
  });

  function stop() {
    if (stopping) return;
    stopping = true;
    server.close(() => {
      store?.close();
      if (existsSync(socketPath)) unlinkSync(socketPath);
      unlinkSync(lockPath);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    });
  }

  await new Promise<void>((ready, fail) => {
    const listenError = (error: Error) => {
      unlinkSync(lockPath);
      fail(error);
    };
    server.once("error", listenError);
    server.listen(socketPath, () => {
      server.off("error", listenError);
      try {
        store = openStore(databasePath);
        ready();
      } catch (error) {
        stop();
        fail(error);
      }
    });
  }).catch(error => {
    if (error.code === "EADDRINUSE") {
      throw new LoungeError("server_exists", `Socket already exists: ${socketPath}. Run lounge status to check it.`);
    }
    throw error;
  });

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.error(`Lounge listening at ${socketPath}`);
}

export function remoteToken() {
  const tokenFile = process.env.LOUNGE_TOKEN_FILE;
  const token = process.env.LOUNGE_TOKEN || (tokenFile ? readFileSync(tokenFile, "utf8").trim() : "");
  if (!token) throw new LoungeError("unauthorized", "Set LOUNGE_TOKEN or LOUNGE_TOKEN_FILE to connect to the hosted test service");
  return token;
}

async function callRemote(base: string, method: string, args: Record<string, unknown>) {
  const url = new URL("/v1/operations", base);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new LoungeError("invalid_request", "LOUNGE_URL must use HTTPS or a local loopback address");
  }
  if (method === "stop") throw new LoungeError("invalid_request", "Stop is available only for a local Lounge server");
  const token = remoteToken();
  const res = await fetch(url, {
    method: "POST",
    body: JSON.stringify({ method, args }),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
    redirect: "error",
  });
  let data: { ok: boolean; code: string; message: string; result: unknown };
  try {
    data = await res.json();
  } catch {
    throw new LoungeError("remote_response", `Lounge returned an unexpected HTTP ${res.status} response for ${method}`);
  }
  if (!data.ok) throw new LoungeError(data.code, data.message);
  return data.result;
}

export function call(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if (process.env.LOUNGE_URL) return callRemote(process.env.LOUNGE_URL, method, args);
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ method, args });
    const req = request({
      socketPath,
      path: "/v1/operations",
      method: "POST",
      agent: false,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!data.ok) throw new LoungeError(data.code, data.message);
          resolve(data.result);
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", error => {
      if (["ENOENT", "ECONNREFUSED", "FailedToOpenSocket"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        reject(new LoungeError("server_unavailable", `Cannot connect to ${socketPath}. Start it with lounge serve.`));
      } else {
        reject(error);
      }
    });
    req.setTimeout(5000, () => req.destroy(new LoungeError("timeout", "Lounge server did not respond")));
    req.end(body);
  });
}
