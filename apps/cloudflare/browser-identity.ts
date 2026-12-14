import { GitHubSignInError, githubAuthorizeUrl, githubCallbackPath, githubIdentity } from "./github-browser";
import { GoogleSignInError, googleAuthorizeUrl, googleCallbackPath, googleIdentity } from "./google-browser";

export type BrowserProvider = "github" | "google";
export type BrowserIdentity = { accountId: string; login: string; provider: BrowserProvider };
export type BrowserIdentityEnv = {
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
};

export function browserProviders(env: BrowserIdentityEnv): BrowserProvider[] {
  const providers: BrowserProvider[] = [];
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) providers.push("github");
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) providers.push("google");
  return providers;
}

export function browserProviderLabel(provider: BrowserProvider) {
  return provider === "google" ? "Google" : "GitHub";
}

export function browserCallbackPath(provider: BrowserProvider) {
  return provider === "google" ? googleCallbackPath : githubCallbackPath;
}

export function browserProviderForCallbackPath(path: string): BrowserProvider | null {
  if (path === githubCallbackPath) return "github";
  if (path === googleCallbackPath) return "google";
  return null;
}

export async function browserAuthorizeUrl(provider: BrowserProvider, env: BrowserIdentityEnv, callback: string, state: string, verifier: string) {
  return provider === "google"
    ? googleAuthorizeUrl(env, callback, state, verifier)
    : githubAuthorizeUrl(env, callback, state, verifier);
}

export async function browserIdentity(provider: BrowserProvider, fetcher: typeof fetch, env: BrowserIdentityEnv,
  redirectUri: string, code: string, verifier: string): Promise<BrowserIdentity> {
  if (provider === "google") {
    const user = await googleIdentity(fetcher, env, redirectUri, code, verifier);
    return { ...user, provider };
  }
  const user = await githubIdentity(fetcher, env, redirectUri, code, verifier);
  return { accountId: user.githubId, login: user.login, provider };
}

export function isBrowserSignInError(error: unknown): error is GitHubSignInError | GoogleSignInError {
  return error instanceof GitHubSignInError || error instanceof GoogleSignInError;
}
