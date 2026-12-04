import {
  AuthorizationError, OAuthAuthorizationServer, OAuthResourceServer,
  authorizationErrorRedirect, insufficientScope, type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import type { AuthEnv, Identity } from "./auth";

export interface OAuthEnv extends AuthEnv {
  MCP_OAUTH_ORIGIN?: string;
  GITHUB_CLIENT_SECRET?: string;
  OAUTH_KV?: unknown;
}

const access = "mcp:access";
const callbackPath = "/auth/github/callback";
const encode = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
const publicFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
const githubErrors = new Set(["incorrect_client_credentials", "redirect_uri_mismatch", "bad_verification_code", "invalid_grant", "invalid_request"]);

class GitHubSignInError extends Error {
  constructor(readonly reason: string, readonly status: number) {
    super("GitHub sign-in failed");
  }
}

function render(title: string, content: string, headers = new Headers(), status = 200, scriptNonce?: string) {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  const navigation = scriptNonce ? `form-action 'none'; script-src 'nonce-${scriptNonce}'` : "form-action 'self'";
  headers.set("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline'; ${navigation}; frame-ancestors 'none'; base-uri 'none'`);
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${encode(title)} · Lounge</title>
    <style>html{color-scheme:dark}body{margin:0;background:#101719;color:#eef4ed;font:1rem/1.6 system-ui,sans-serif}main{width:min(29rem,calc(100% - 4rem));margin:clamp(3rem,14vh,9rem) auto;padding:1.5rem;background:#172124;border:1px solid #344449;border-radius:.9rem}h1{line-height:1.15;overflow-wrap:anywhere}p{color:#b6c5c4;overflow-wrap:anywhere}strong,a{color:#adf1ca}form{display:flex;gap:.7rem;flex-wrap:wrap;margin-top:1.4rem}button{font:inherit;font-weight:650;cursor:pointer;padding:.6rem 1rem;border-radius:.5rem;border:1px solid #344449}button[value=approve]{background:#adf1ca;color:#10231a}button[value=deny]{background:transparent;color:#eef4ed}a:focus-visible,button:focus-visible{outline:2px solid #adf1ca;outline-offset:3px}</style>
    <main><a href="/">Lounge</a><h1>${encode(title)}</h1>${content}</main></html>`, { status, headers });
}

function consentPage(details: ConsentDescription, handle: string, headers: Headers) {
  const name = encode(details.clientName);
  const publisher = details.clientDomain
    ? `Client publisher: <strong>${encode(details.clientDomain)}</strong>.`
    : "This client registered its own name. Continue only if you started connecting it.";
  const destination = `<strong>${encode(details.redirectHost)}</strong>${details.redirectIsLoopback ? " (an app on this device)" : ""}`;
  return render("Connect your agent", `<p>Allow <strong>${name}</strong> to view your Lounge rooms and manage their tasks and journals with your permissions.</p>
    <p>${publisher} The connection will return to ${destination}.</p>
    <form method="post" action="/authorize">
      <input type="hidden" name="handle" value="${encode(handle)}">
      <button type="submit" name="decision" value="approve">Continue with GitHub</button>
      <button type="submit" name="decision" value="deny">Cancel</button>
    </form>`, headers);
}

// End the form navigation before following a provider or client redirect.
function continueInBrowser(location: string, title: string, label: string, headers = new Headers()) {
  const nonce = crypto.randomUUID();
  headers.delete("Location");
  return render(title, `<p><a id="continue" href="${encode(location)}">${label}</a></p>
    <script nonce="${nonce}">window.location.replace(document.getElementById("continue").href);</script>`, headers, 200, nonce);
}

function redirect(location: string, headers = new Headers()) {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(null, { status: 302, headers });
}

async function pkceChallenge(verifier: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function githubIdentity(fetcher: typeof fetch, env: OAuthEnv, redirect_uri: string, code: string, code_verifier: string): Promise<Identity> {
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
  const githubId = String(user.id);
  return { githubId, login: user.login, actor: `github:${githubId}:mcp-${crypto.randomUUID().slice(0, 12)}` };
}

export function createBrowserOAuth(
  origin: string, handleMcp: (request: Request, env: OAuthEnv, identity: Identity) => Promise<Response>,
  fetcher = publicFetch,
) {
  const resource = `${origin}/mcp`;
  const callback = origin + callbackPath;
  const issuer = new OAuthAuthorizationServer<OAuthEnv>({
    issuer: origin, resources: [resource], clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true, scopesSupported: [access], accessTokenTTL: 3600,
  });
  const mcp = new OAuthResourceServer<OAuthEnv, Identity>({
    resourceMetadata: { resource, authorization_servers: [origin], resource_name: "Lounge" },
    requiredScopes: [access],
    validateToken: env => (audience, token) => issuer.validateToken<Identity>(audience, token, env),
    handler: { fetch(request, env, ctx) {
      if (!ctx.auth.scope.includes(access)) return insufficientScope(ctx.auth, [access]);
      return handleMcp(request, env, ctx.props);
    } },
  });

  return async (request: Request, env: OAuthEnv, ctx: Parameters<typeof issuer.fetch>[2]) => {
    const url = new URL(request.url);
    if (url.pathname === "/mcp" || url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return mcp.fetch(request, env, ctx);
    }
    if (url.pathname !== "/authorize" && url.pathname !== callbackPath) return issuer.fetch(request, env, ctx);

    const oauth = issuer.getOAuthApi(env);
    let step = "request";
    try {
      if (url.pathname === "/authorize" && request.method === "GET") {
        const parsed = await oauth.parseAuthRequest(request);
        const details = await oauth.describeConsent(parsed);
        const consent = await oauth.beginConsent(parsed);
        return consentPage(details, consent.handle, consent.headers);
      }
      if (url.pathname === "/authorize" && request.method === "POST") {
        const form = await request.formData();
        const handle = String(form.get("handle") ?? "");
        if (form.get("decision") !== "approve") {
          const denied = await oauth.denyConsent(request, handle);
          return continueInBrowser(denied.redirectTo, "Connection canceled", "Return to your agent", denied.headers);
        }
        const approved = await oauth.approveConsent(request, handle);
        const verifier = crypto.randomUUID() + crypto.randomUUID();
        const upstream = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
        const github = new URL("https://github.com/login/oauth/authorize");
        github.search = new URLSearchParams({
          client_id: env.GITHUB_CLIENT_ID!, redirect_uri: callback, state: upstream.state,
          code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256",
        }).toString();
        return continueInBrowser(github.href, "Continue to GitHub", "Open GitHub", upstream.headers);
      }
      if (url.pathname === callbackPath && request.method === "GET") {
        step = "browser_session";
        const upstream = await oauth.finishUpstream<{ verifier: string }>(request);
        const code = url.searchParams.get("code");
        if (!code || url.searchParams.has("error")) {
          return redirect(authorizationErrorRedirect(upstream.request, "access_denied"), upstream.headers);
        }
        step = "github_identity";
        const identity = await githubIdentity(fetcher, env, callback, code, upstream.data.verifier);
        step = "client_grant";
        const granted = await oauth.completeAuthorization({
          request: upstream.request, userId: identity.githubId, scope: [access], metadata: {},
          props: identity, revokeExistingGrants: false,
        });
        return redirect(granted.redirectTo, upstream.headers);
      }
      return new Response(null, { status: 405 });
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) {
        return request.method === "POST"
          ? continueInBrowser(error.redirectTo, "Could not connect Lounge", "Return to your agent")
          : redirect(error.redirectTo);
      }
      const reason = error instanceof GitHubSignInError ? error.reason : error instanceof AuthorizationError ? error.code : error instanceof Error ? error.name : "unknown";
      console.error("MCP browser sign-in failed", url.pathname, step, reason, error instanceof GitHubSignInError ? error.status : "");
      const message = error instanceof AuthorizationError && step === "browser_session"
        ? "This sign-in session expired or returned in a different browser. Start a new connection from your agent and finish it in the same browser."
        : step === "github_identity" ? "Lounge could not verify your GitHub sign-in. Start a new connection from your agent or use CLI sign-in from the homepage."
        : "Start the connection again from your agent. If the problem persists, use the CLI sign-in on the Lounge homepage.";
      return render("Could not connect Lounge", `<p>${message}</p>`, new Headers(), error instanceof AuthorizationError ? 400 : 502);
    }
  };
}
