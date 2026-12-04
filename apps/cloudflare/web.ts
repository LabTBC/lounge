import { LoungeError } from "../../packages/protocol";
import { hash } from "./auth";
import { githubAuthorizeUrl, githubCallbackPath, githubIdentity } from "./github-browser";
import type { OAuthEnv } from "./mcp-oauth";
import { execute, memberRooms, memberRoomDetail, type D1 } from "./store";
import { createRoomPage, createRoomPath, roomPage, roomsPage, webMessage, type RoomDraft } from "./web-pages";

const sessionCookie = "__Host-lounge-session";
const loginCookie = "__Host-lounge-web-login";
const statePrefix = "lounge-web-";
const loginLifetime = 600;
const sessionLifetime = 7 * 86400;
const roomPath = /^\/rooms\/([a-z0-9][a-z0-9-]{0,63})$/;
const random = () => (crypto.randomUUID() + crypto.randomUUID()).replaceAll("-", "");
const now = () => Math.floor(Date.now() / 1000);

function cookie(request: Request, name: string) {
  const prefix = name + "=";
  const value = request.headers.get("Cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
  return value && /^[a-f0-9]{64}$/.test(value) ? value : null;
}

function setCookie(name: string, value: string, age: number) {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;
}

function redirect(location: string, cookies: string[] = []) {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 303, headers });
}

async function createRoom(request: Request, db: D1, githubId: string, login: string) {
  const form = await request.formData().catch(() => null);
  if (!form) return createRoomPage(login, undefined, { message: "Enter the room details and try again.", status: 400 });
  const field = (name: keyof RoomDraft) => {
    const value = form.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  const draft: RoomDraft = {
    name: field("name"), room: field("room"), goal: field("goal"), context: field("context"),
    visibility: field("visibility") || "private", "public-description": field("public-description"),
  };
  if (!draft.name || !draft.room || !draft.goal) {
    return createRoomPage(login, draft, { message: "Enter a room name, room ID, and goal.", status: 400 });
  }
  try {
    await execute(db, "room_create", draft, { githubId, login, actor: `github:${githubId}:web` }, undefined, "web");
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

export function isWebRequest(url: URL) {
  return url.pathname === "/rooms" || url.pathname.startsWith("/rooms/") ||
    url.pathname === "/auth/web/github" || url.pathname === "/auth/web/sign-out" ||
    (url.pathname === githubCallbackPath && url.searchParams.get("state")?.startsWith(statePrefix));
}

export async function handleWeb(
  request: Request, url: URL, env: OAuthEnv, enabled: boolean,
  fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init),
) {
  const path = url.pathname;
  const signOut = path === "/auth/web/sign-out";
  const newRoom = path === createRoomPath;
  const methods = signOut ? ["POST"] : newRoom ? ["GET", "POST"] : ["GET"];
  if (!methods.includes(request.method)) return new Response(null, { status: 405, headers: { Allow: methods.join(", ") } });
  if (!enabled) return webMessage("Web sign-in is unavailable", "Try again later or return to the Lounge homepage.", 503);
  if (request.method === "POST" && request.headers.get("Origin") !== url.origin) {
    return new Response(null, { status: 403 });
  }
  const db = env.DB;
  const session = cookie(request, sessionCookie);
  const sessionHash = session ? await hash(session) : null;
  const callback = url.origin + githubCallbackPath;

  try {
    if (path === "/auth/web/github") {
      const next = url.searchParams.get("next") ?? "";
      const returnPath = roomPath.test(next) || next === createRoomPath ? next : "/rooms";
      const verifier = random();
      const state = statePrefix + random();
      await db.batch([
        db.prepare("DELETE FROM web_logins WHERE expires_at <= ?").bind(now()),
        db.prepare("INSERT INTO web_logins VALUES (?, ?, ?, ?)").bind(
          await hash(state), await hash(verifier), returnPath, now() + loginLifetime),
      ]);
      return redirect(await githubAuthorizeUrl(env, callback, state, verifier), [setCookie(loginCookie, verifier, loginLifetime)]);
    }

    if (path === githubCallbackPath) {
      const state = url.searchParams.get("state") ?? "";
      const verifier = cookie(request, loginCookie);
      const pending = verifier && await db.prepare(`DELETE FROM web_logins
        WHERE state_hash = ? AND verifier_hash = ? AND expires_at > ? RETURNING return_path`)
        .bind(await hash(state), await hash(verifier), now()).first();
      if (!pending || typeof pending.return_path !== "string") {
        return webMessage("Sign-in expired", "Start GitHub sign-in again and finish it in the same browser.", 400);
      }
      const cookies = [setCookie(loginCookie, "", 0)];
      const code = url.searchParams.get("code");
      if (!code || url.searchParams.has("error")) return redirect("/rooms", cookies);
      const account = await githubIdentity(fetcher, env, callback, code, verifier);
      const token = random();
      await db.batch([
        db.prepare("DELETE FROM web_sessions WHERE expires_at <= ? OR token_hash = ?").bind(now(), sessionHash),
        db.prepare("INSERT INTO web_sessions VALUES (?, ?, ?, ?)").bind(
          await hash(token), account.githubId, account.login, now() + sessionLifetime),
        db.prepare("UPDATE room_access SET github_login = ? WHERE github_id = ? AND github_login IS NOT ?")
          .bind(account.login, account.githubId, account.login),
      ]);
      return redirect(pending.return_path, [...cookies, setCookie(sessionCookie, token, sessionLifetime)]);
    }

    if (signOut) {
      if (sessionHash) await db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").bind(sessionHash).all();
      return redirect("/rooms", [setCookie(sessionCookie, "", 0)]);
    }

    const slug = roomPath.exec(path)?.[1];
    if (!slug && !newRoom && path !== "/rooms") return webMessage("Room not found", "Check the room address and try again.", 404);
    const user = sessionHash && await db.prepare(
      "SELECT github_id, github_login FROM web_sessions WHERE token_hash = ? AND expires_at > ?",
    ).bind(sessionHash, now()).first();
    if (!user) return newRoom && request.method === "POST"
      ? webMessage("Sign in to create a room", "Your session may have expired. Go to My rooms and sign in again.", 401)
      : roomsPage(null, [], slug || newRoom ? path : undefined);
    const login = String(user.github_login);
    const githubId = String(user.github_id);
    if (newRoom) return request.method === "POST" ? await createRoom(request, db, githubId, login) : createRoomPage(login);
    if (!slug) return roomsPage(login, await memberRooms(db, githubId));
    const cursor = Number(url.searchParams.get("before"));
    const before = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : null;
    const detail = await memberRoomDetail(db, githubId, slug, before);
    return detail ? roomPage(login, detail, before)
      : webMessage("Room not found", "This room may be unavailable to your GitHub account.", 404, login);
  } catch (error) {
    console.error("Lounge web request failed", error instanceof Error ? error.name : "Unknown error");
    return webMessage("Lounge is temporarily unavailable", "Return to My rooms and try again.", 502);
  }
}
