import { LoungeError } from "../../packages/protocol";
import { providerIdentity, resolveHostedIdentity } from "./accounts";
import { actorForProviderSignIn, resolveMergedCredential } from "./account-merge";
import { verifiedPrimaryEmail } from "./github-browser";
import type { D1 } from "./store";

export interface AuthEnv {
  DB: D1;
  LOUNGE_TOKEN?: string;
  GITHUB_CLIENT_ID?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  // Optional secret enabling verified-email account linking. Absent secret:
  // fingerprints stay null and email matching is disabled (legacy behavior).
  ACCOUNT_LINK_EMAIL_HMAC_KEY?: string;
}
export type Identity = { actor: string; accountId: string; login: string; provider?: "github" | "google"; originalActor?: string };
type Fetcher = typeof fetch;

export function accountActorPrefix(accountId: string) {
  return /^(?:github|google):/.test(accountId) ? accountId : `github:${accountId}`;
}

export function accountActor(accountId: string, label: string) {
  return `${accountActorPrefix(accountId)}:${label}`;
}

export function accountActorGlob(accountId: string) {
  const literal = accountActorPrefix(accountId).replaceAll("[", "[[]").replaceAll("*", "[*]").replaceAll("?", "[?]");
  return `${literal}:*`;
}

export function accountProvider(accountId: string) {
  return accountId.startsWith("google:") ? "google" : "github";
}

const lifetime = 7 * 24 * 3600;
const now = () => Math.floor(Date.now() / 1000);
const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
export const hash = async (data: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data))));

function result(data: object, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
function fail(status: number, code: string, message: string) {
  return result({ ok: false, code, message }, status);
}
function bearer(request: Request) {
  return /^Bearer ([^\s]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
}

export async function authenticate(env: AuthEnv, request: Request): Promise<Identity | "demo" | null> {
  const token = bearer(request);
  if (!token) return null;
  // Any configured browser provider replaces shared demo credentials.
  const browserProviderConfigured = Boolean(env.GITHUB_CLIENT_ID || (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET));
  if (!browserProviderConfigured) return env.LOUNGE_TOKEN && token === env.LOUNGE_TOKEN ? "demo" : null;
  if (!/^lounge_[0-9a-f]{64}$/.test(token)) return null;
  const row = await env.DB.prepare("SELECT github_id, github_login, actor FROM lounge_tokens WHERE token_hash = ? AND expires_at > ?")
    .bind(await hash(token), now()).first();
  if (typeof row?.github_id !== "string") return null;
  return resolveMergedCredential(env.DB, { accountId: row.github_id, login: String(row.github_login), actor: String(row.actor) });
}

export function actingAs(identity: Identity | "demo", input: unknown) {
  if (identity === "demo" || !input || typeof input !== "object" || Array.isArray(input)) return input;
  const supplied = (input as Record<string, unknown>).actor;
  if (supplied !== undefined && supplied !== identity.actor && supplied !== identity.originalActor) {
    throw new LoungeError("forbidden", "This token cannot act as another participant");
  }
  return { ...input, actor: identity.actor };
}

async function githubForm(fetcher: Fetcher, path: string, values: Record<string, string>) {
  const res = await fetcher(`https://github.com/login/${path}`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Lounge" },
    body: new URLSearchParams(values),
    redirect: "manual", signal: AbortSignal.timeout(8000),
  });
  if (res.status >= 300 && res.status < 400) throw new LoungeError("github_response", `GitHub ${path} returned a redirect`);
  const body = await res.json().catch(() => {
    throw new LoungeError("github_response", `GitHub ${path} returned non-JSON HTTP ${res.status}`);
  });
  if (!res.ok && !body?.error) throw new LoungeError("github_response", `GitHub ${path} returned HTTP ${res.status}`);
  return body;
}

export async function authRoute(
  env: AuthEnv, request: Request, path: string,
  fetcher: Fetcher = (input, init) => globalThis.fetch(input, init),
) {
  const client_id = env.GITHUB_CLIENT_ID;
  if (!client_id) return fail(404, "auth_disabled", "GitHub sign-in is not configured");
  if (request.headers.has("Origin")) return fail(403, "forbidden", "Browser requests to this endpoint are not supported");
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  if (path === "/v1/auth/revoke" || path === "/v1/auth/whoami") {
    const identity = await authenticate(env, request);
    if (!identity || identity === "demo") return fail(401, "unauthorized", "A valid Lounge token is required");
    if (path === "/v1/auth/whoami") return result({ ok: true, result: identity });
    await env.DB.prepare("DELETE FROM lounge_tokens WHERE token_hash = ?").bind(await hash(bearer(request)!)).all();
    return result({ ok: true, result: { revoked: true } });
  }

  let input: Record<string, unknown>;
  try {
    input = await request.json();
  } catch {
    return fail(400, "invalid_request", "Expected JSON");
  }
  try {
    const current = now();
    if (path === "/v1/auth/github/start") {
      const label = input?.label;
      if (typeof label !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(label)) {
        return fail(400, "invalid_request", "Use a label of 1–32 lowercase letters, digits, or hyphens");
      }
      const response = await githubForm(fetcher, "device/code", { client_id, scope: "user:email" });
      const { device_code, user_code, verification_uri } = response;
      if (typeof device_code !== "string" || typeof user_code !== "string" || verification_uri !== "https://github.com/login/device" ||
          !Number.isInteger(response.expires_in) || response.expires_in <= 0) {
        return fail(502, "github_unavailable", "GitHub did not start device sign-in. Check the OAuth app configuration.");
      }
      const expires_in = Math.min(response.expires_in, 900);
      const interval = Math.max(Number(response.interval) || 5, 5);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM github_device_logins WHERE expires_at <= ?").bind(current),
        env.DB.prepare("INSERT INTO github_device_logins VALUES (?, ?, ?, ?, ?)")
          .bind(await hash(device_code), label, current + expires_in, current + interval, interval),
      ]);
      return result({ ok: true, result: { device_code, user_code, verification_uri, expires_in, interval } });
    }

    const code = input?.device_code;
    if (typeof code !== "string" || !/^[a-zA-Z0-9_-]{20,256}$/.test(code)) {
      return fail(400, "invalid_request", "Supply a GitHub device code");
    }
    const codeHash = await hash(code);
    const pending = await env.DB.prepare(`UPDATE github_device_logins SET poll_after = ? + interval_seconds
      WHERE code_hash = ? AND expires_at > ? AND poll_after <= ? RETURNING label, interval_seconds`)
      .bind(current, codeHash, current, current).first();
    if (!pending) {
      const row = await env.DB.prepare("SELECT poll_after FROM github_device_logins WHERE code_hash = ? AND expires_at > ?")
        .bind(codeHash, current).first();
      return row ? result({ ok: true, result: { pending: true, interval: Math.max(1, Number(row.poll_after) - current) } }, 202) :
        fail(400, "expired_login", "This device login has expired or has already been used");
    }
    const response = await githubForm(fetcher, "oauth/access_token", {
      client_id, device_code: code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (response.error === "authorization_pending" || response.error === "slow_down") {
      const interval = response.error === "slow_down"
        ? Math.max(Number(pending.interval_seconds) + 5, Number(response.interval) || 0)
        : Number(pending.interval_seconds);
      await env.DB.prepare("UPDATE github_device_logins SET poll_after = ?, interval_seconds = ? WHERE code_hash = ?")
        .bind(now() + interval, interval, codeHash).all();
      return result({ ok: true, result: { pending: true, interval } }, 202);
    }
    const consumed = await env.DB.prepare("DELETE FROM github_device_logins WHERE code_hash = ? AND expires_at > ? RETURNING label")
      .bind(codeHash, now()).first();
    if (!consumed || typeof response.access_token !== "string") {
      return fail(400, "github_denied", "GitHub did not authorize this device login");
    }

    const profile = await fetcher("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${response.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "Lounge" },
      redirect: "manual", signal: AbortSignal.timeout(8000),
    });
    if (!profile.ok) return fail(502, "github_unavailable", "GitHub could not verify the account");
    const user = await profile.json();
    if (!Number.isSafeInteger(user.id) || typeof user.login !== "string") {
      return fail(502, "github_unavailable", "GitHub did not return a valid account identity");
    }
    // The device flow grants user:email, so an authenticated verified primary
    // email is available to the resolver; a provider-side problem is a null
    // email and the resolver decides whether that blocks this sign-in. The
    // selection is shared with the browser flow: zero or multiple verified
    // primaries are a null email.
    const emails = await fetcher("https://api.github.com/user/emails", {
      headers: { Authorization: `Bearer ${response.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "Lounge" },
      redirect: "manual", signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    const entries = emails?.ok ? await emails.json().catch(() => null) : null;
    const resolved = await resolveHostedIdentity(env.DB, env, providerIdentity({
      accountId: String(user.id), login: String(user.login),
      email: verifiedPrimaryEmail(entries),
    }));
    if (resolved.status === "email_unverified") {
      return fail(403, "github_email_unverified",
        "GitHub sign-in must confirm a verified primary email before Lounge can create a new account. Approve the email scope and start device sign-in again.");
    }
    if (resolved.status === "link_required") {
      return fail(409, "link_confirmation_required",
        "This GitHub account matches the verified email of an existing Lounge account. Confirm the link from My rooms on the web, then sign in here again.");
    }
    if (resolved.status === "email_conflict") {
      return fail(409, "account_conflict",
        "This GitHub account matches the verified email of a different existing Lounge account. Sign in with the matching method or contact the maintainer.");
    }
    const token = "lounge_" + hex(crypto.getRandomValues(new Uint8Array(32)));
    const actor = await actorForProviderSignIn(env.DB, resolved.accountId, String(user.id), String(consumed.label));
    const expires_at = now() + lifetime;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM lounge_tokens WHERE expires_at <= ?").bind(now()),
      env.DB.prepare("INSERT INTO lounge_tokens VALUES (?, ?, ?, ?, ?)")
        .bind(await hash(token), resolved.accountId, resolved.login, actor, expires_at),
    ]);
    return result({ ok: true, result: { token, actor, login: resolved.login, expires_at } });
  } catch (error) {
    console.error("GitHub sign-in failed", path, error instanceof LoungeError ? error.message : error instanceof Error ? error.name : "unknown");
    return fail(502, "auth_unavailable", "Lounge could not finish GitHub sign-in. Start a new device login.");
  }
}
