import type { VerifiedEmail } from "./accounts";

type GoogleConfig = { GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string };

export const googleCallbackPath = "/auth/google/callback";
const googleErrors = new Set(["invalid_client", "invalid_grant", "invalid_request", "redirect_uri_mismatch", "unauthorized_client"]);

export class GoogleSignInError extends Error {
  constructor(readonly reason: string, readonly status: number) {
    super("Google sign-in failed");
  }
}

async function pkceChallenge(verifier: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// The room-visible login is a stable label derived from the profile name.
// The verified email is used for matching and private account settings only.
function googleLogin(name: unknown, subject: string) {
  const slug = typeof name === "string"
    ? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 39).replace(/-+$/g, "")
    : "";
  if (slug) return slug;
  const seed = subject.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12).toLowerCase();
  return seed ? `google-user-${seed}` : "google-user";
}

export async function googleIdentity(fetcher: typeof fetch, env: GoogleConfig, redirect_uri: string, code: string, code_verifier: string) {
  const response = await fetcher("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Lounge" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, redirect_uri, code,
      code_verifier, grant_type: "authorization_code",
    }),
    signal: AbortSignal.timeout(8000), redirect: "manual",
  });
  const tokenResult = await response.json().catch(() => null);
  const reported = tokenResult?.error;
  if (!response.ok || typeof tokenResult?.access_token !== "string" || !tokenResult.access_token) {
    const reason = typeof reported === "string" && googleErrors.has(reported) ? reported : "google_exchange_failed";
    throw new GoogleSignInError(reason, response.status);
  }
  const profile = await fetcher("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokenResult.access_token}`, Accept: "application/json", "User-Agent": "Lounge" },
    signal: AbortSignal.timeout(8000), redirect: "manual",
  });
  if (!profile.ok) throw new GoogleSignInError("google_profile_failed", profile.status);
  const user = await profile.json().catch(() => null);
  if (!user || typeof user.sub !== "string" || !user.sub || user.sub.length > 255 ||
      typeof user.email !== "string" || !user.email || user.email.length > 320 || user.email_verified !== true) {
    throw new GoogleSignInError("google_profile_invalid", profile.status);
  }
  // encodeURIComponent leaves `*` unescaped, but account IDs are later used
  // in SQLite GLOB prefixes for actor ownership checks. `:` is already
  // percent-encoded, so the ID stays a single segment in actor IDs.
  const accountId = `google:${encodeURIComponent(user.sub).replaceAll("*", "%2A")}`;
  // The verified OpenID email is transient: it flows to the in-memory
  // account resolver for fingerprint matching and nowhere else. The stable
  // provider identifier is the `sub`, never the email.
  const email: VerifiedEmail = { kind: "verified-email", value: user.email };
  return { accountId, login: googleLogin(user.name, user.sub), email };
}

export async function googleAuthorizeUrl(env: GoogleConfig, callback: string, state: string, verifier: string) {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!, redirect_uri: callback, state, response_type: "code",
    scope: "openid email profile", code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256",
  }).toString();
  return url.href;
}
