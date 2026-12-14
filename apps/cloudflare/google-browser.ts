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
  // encodeURIComponent intentionally leaves `*` unescaped, but account IDs
  // are later used in SQLite GLOB prefixes for actor ownership checks.
  return { accountId: `google:${encodeURIComponent(user.sub).replaceAll("*", "%2A")}`, login: user.email as string };
}

export async function googleAuthorizeUrl(env: GoogleConfig, callback: string, state: string, verifier: string) {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!, redirect_uri: callback, state, response_type: "code",
    scope: "openid email profile", code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256",
  }).toString();
  return url.href;
}
