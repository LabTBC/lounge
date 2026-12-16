import type { VerifiedEmail } from "./accounts";

type GitHubConfig = { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string };

export const githubCallbackPath = "/auth/github/callback";
const githubErrors = new Set(["incorrect_client_credentials", "redirect_uri_mismatch", "bad_verification_code", "invalid_grant", "invalid_request"]);

export class GitHubSignInError extends Error {
  constructor(readonly reason: string, readonly status: number) {
    super("GitHub sign-in failed");
  }
}

async function pkceChallenge(verifier: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// Accepts exactly one verified primary address from the authenticated
// /user/emails list; zero or multiple verified primaries are ambiguous and
// yield null. Shared with the Device Flow reader in auth.ts so both flows
// reject ambiguity identically. The optional public profile `email` field is
// ignored: only the authenticated endpoint proves a private verified primary
// email.
export function verifiedPrimaryEmail(payload: unknown): VerifiedEmail | null {
  if (!Array.isArray(payload)) return null;
  const primaries = payload.filter(entry =>
    entry && typeof entry === "object" &&
    (entry as { primary?: unknown }).primary === true &&
    (entry as { verified?: unknown }).verified === true &&
    typeof (entry as { email?: unknown }).email === "string");
  return primaries.length === 1 ? { kind: "verified-email", value: (primaries[0] as { email: string }).email } : null;
}

export async function githubIdentity(fetcher: typeof fetch, env: GitHubConfig, redirect_uri: string, code: string, code_verifier: string) {
  const response = await fetcher("https://github.com/login/oauth/access_token", {
    method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Lounge" },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID!, client_secret: env.GITHUB_CLIENT_SECRET!, redirect_uri, code, code_verifier,
    }),
    signal: AbortSignal.timeout(8000), redirect: "manual",
  });
  const tokenResult = await response.json().catch(() => null);
  const reported = tokenResult?.error;
  if (!response.ok || typeof tokenResult?.access_token !== "string" || !tokenResult.access_token) {
    const reason = typeof reported === "string" && githubErrors.has(reported) ? reported : "github_exchange_failed";
    throw new GitHubSignInError(reason, response.status);
  }
  const { access_token } = tokenResult;
  const profile = await fetcher("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${access_token}`, Accept: "application/vnd.github+json", "User-Agent": "Lounge" },
    signal: AbortSignal.timeout(8000), redirect: "manual",
  });
  if (!profile.ok) throw new GitHubSignInError("github_profile_failed", profile.status);
  const user = await profile.json();
  if (!Number.isSafeInteger(user.id) || typeof user.login !== "string") throw new GitHubSignInError("github_profile_invalid", profile.status);
  // A declined or missing email scope must not fail the sign-in for an
  // already known identity, so an emails lookup problem is a null email,
  // not an error. New identities without a verified email are refused by
  // the account resolver instead.
  const emails = await fetcher("https://api.github.com/user/emails", {
    headers: { Authorization: `Bearer ${access_token}`, Accept: "application/vnd.github+json", "User-Agent": "Lounge" },
    signal: AbortSignal.timeout(8000), redirect: "manual",
  }).catch(() => null);
  const email = emails?.ok ? verifiedPrimaryEmail(await emails.json().catch(() => null)) : null;
  const githubId = String(user.id);
  return { githubId, login: user.login as string, email };
}

export async function githubAuthorizeUrl(env: GitHubConfig, callback: string, state: string, verifier: string) {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID!, redirect_uri: callback, state,
    scope: "user:email", code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256",
  }).toString();
  return url.href;
}
