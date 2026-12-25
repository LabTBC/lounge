import {
  AuthorizationError, OAuthAuthorizationServer, OAuthError, OAuthResourceServer,
  authorizationErrorRedirect, insufficientScope, type AuthRequest, type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { providerIdentity, resolveHostedIdentity } from "./accounts";
import { actorForProviderSignIn, resolveMergedCredential } from "./account-merge";
import { type AuthEnv, type Identity } from "./auth";
import { browserAuthorizeUrl, browserCallbackPath, browserIdentity, browserProviderForCallbackPath,
  browserProviderLabel, browserProviders, isBrowserSignInError, type BrowserProvider } from "./browser-identity";

export interface OAuthEnv extends AuthEnv {
  MCP_OAUTH_ORIGIN?: string;
  GITHUB_CLIENT_SECRET?: string;
  OAUTH_KV?: unknown;
}

const access = "mcp:access";
// ChatGPT has its own canonical resource and scope. Tokens remain
// audience-bound in both directions while exposing the full Lounge contract.
export const chatgptMcpPath = "/mcp/chatgpt";
export const chatgptScope = "chatgpt:access";
const encode = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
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

function consentPage(details: ConsentDescription, handle: string, headers: Headers, providers: readonly BrowserProvider[]) {
  const name = encode(details.clientName);
  const publisher = details.clientDomain
    ? `Client publisher: <strong>${encode(details.clientDomain)}</strong>.`
    : "This client registered its own name. Continue only if you started connecting it.";
  const destination = `<strong>${encode(details.redirectHost)}</strong>${details.redirectIsLoopback ? " (an app on this device)" : ""}`;
  const providerButtons = providers.map(provider =>
    `<button type="submit" name="decision" value="${provider}">Continue with ${browserProviderLabel(provider)}</button>`,
  ).join("");
  return render("Connect your agent", `<p>Allow <strong>${name}</strong> to view and manage Lounge rooms, membership, tasks, invitations, projects, and knowledge with your existing permissions.</p>
    <p>${publisher} The connection will return to ${destination}.</p>
    <form method="post" action="/authorize">
      <input type="hidden" name="handle" value="${encode(handle)}">
      ${providerButtons}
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

function agentLabel(clientName: string | undefined) {
  const label = (clientName ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return label && label !== "web" ? label : `mcp-${crypto.randomUUID().slice(0, 12)}`;
}

// Grants persisted before the provider-neutral identity refactor kept props
// as { actor, githubId, login }; current grants persist Identity
// { actor, accountId, login, provider? }. Normalize the legacy GitHub-only
// shape so existing grants keep working, and refuse anything else instead of
// handing a partial identity to D1-bound operations (a legacy grant reached
// room_list with accountId undefined and failed with D1_TYPE_ERROR).
function identityFromProps(props: unknown): Identity {
  const invalid = "Saved sign-in identity is not recognized. Reconnect Lounge to refresh this grant.";
  if (!props || typeof props !== "object" || Array.isArray(props)) {
    throw new OAuthError("invalid_token", { description: invalid });
  }
  const saved = props as { actor?: unknown; accountId?: unknown; githubId?: unknown; login?: unknown; provider?: unknown };
  const accountId = typeof saved.accountId === "string" && saved.accountId ? saved.accountId
    : typeof saved.githubId === "string" && saved.githubId ? saved.githubId : null;
  if (!accountId || typeof saved.actor !== "string" || !saved.actor || typeof saved.login !== "string" || !saved.login) {
    throw new OAuthError("invalid_token", { description: invalid });
  }
  return { actor: saved.actor, accountId, login: saved.login,
    ...(saved.provider === "github" || saved.provider === "google" ? { provider: saved.provider } : {}) };
}

// Rebuilds the original /authorize request so a linking confirmation can
// restart the MCP connection after the canonical account is resolved.
function authorizeRestartUrl(request: AuthRequest) {
  const params = new URLSearchParams({
    response_type: request.responseType, client_id: request.clientId, redirect_uri: request.redirectUri,
    scope: request.scope.join(" "),
  });
  // `state` is optional: clients that sent none must not receive a literal
  // "undefined" on the resumed request or the final redirect.
  if (request.state) params.set("state", request.state);
  if (request.codeChallenge) params.set("code_challenge", request.codeChallenge);
  if (request.codeChallengeMethod) params.set("code_challenge_method", request.codeChallengeMethod);
  if (request.resource) params.set("resource", request.resource);
  return `/authorize?${params.toString()}`;
}

export function createBrowserOAuth(
  origin: string, handleMcp: (request: Request, env: OAuthEnv, identity: Identity) => Promise<Response>,
  handleChatgpt: (request: Request, env: OAuthEnv, identity: Identity) => Promise<Response>,
  fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init),
) {
  const resource = `${origin}/mcp`;
  const chatgptResource = `${origin}${chatgptMcpPath}`;
  const chatgptMetadataPath = `/.well-known/oauth-protected-resource${chatgptMcpPath}`;
  const issuer = new OAuthAuthorizationServer<OAuthEnv>({
    // ChatGPT is a second declared resource with its own full-access scope;
    // defaultResource keeps resource-less /authorize requests resolving to
    // /mcp exactly as before the second resource existed. legacyGrantResource
    // keeps /mcp the implicit destination for grants and access tokens issued
    // before resource binding: with two resources the provider no longer
    // falls back to a sole resource, and an unbound record is rejected without
    // a migration destination (@cloudflare/workers-oauth-provider 1.4.0,
    // resolveStoredTokenAudience and resolveGrantBinding).
    issuer: origin, resources: [resource, chatgptResource], defaultResource: resource, legacyGrantResource: resource,
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true, scopesSupported: [access, chatgptScope], accessTokenTTL: 3600,
  });
  const validate = (env: OAuthEnv) => async (audience: string, token: string) => {
    const validation = await issuer.validateToken<Identity>(audience, token, env);
    if (!validation) return null;
    const identity = await resolveMergedCredential(env.DB, identityFromProps(validation.props));
    return identity ? { ...validation, props: identity } : null;
  };
  const mcp = new OAuthResourceServer<OAuthEnv, Identity>({
    resourceMetadata: { resource, authorization_servers: [origin], resource_name: "Lounge" },
    requiredScopes: [access],
    validateToken: validate,
    handler: { fetch(request, env, ctx) {
      if (!ctx.auth.scope.includes(access)) return insufficientScope(ctx.auth, [access]);
      return handleMcp(request, env, ctx.props);
    } },
  });
  const chatgpt = new OAuthResourceServer<OAuthEnv, Identity>({
    resourceMetadata: { resource: chatgptResource, authorization_servers: [origin], resource_name: "Lounge for ChatGPT" },
    requiredScopes: [chatgptScope],
    validateToken: validate,
    handler: { fetch(request, env, ctx) {
      if (!ctx.auth.scope.includes(chatgptScope)) return insufficientScope(ctx.auth, [chatgptScope]);
      return handleChatgpt(request, env, ctx.props);
    } },
  });

  return async (request: Request, env: OAuthEnv, ctx: Parameters<typeof issuer.fetch>[2]) => {
    const url = new URL(request.url);
    if (url.pathname === chatgptMcpPath || url.pathname === chatgptMetadataPath) return chatgpt.fetch(request, env, ctx);
    if (url.pathname === "/mcp" || url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return mcp.fetch(request, env, ctx);
    }
    const callbackProvider = browserProviderForCallbackPath(url.pathname);
    if (url.pathname !== "/authorize" && !callbackProvider) return issuer.fetch(request, env, ctx);

    const oauth = issuer.getOAuthApi(env);
    let step = "request";
    try {
      if (url.pathname === "/authorize" && request.method === "GET") {
        const parsed = await oauth.parseAuthRequest(request);
        const details = await oauth.describeConsent(parsed);
        const consent = await oauth.beginConsent(parsed);
        return consentPage(details, consent.handle, consent.headers, browserProviders(env));
      }
      if (url.pathname === "/authorize" && request.method === "POST") {
        const form = await request.formData();
        const handle = String(form.get("handle") ?? "");
        const provider = form.get("decision");
        if (provider === "deny") {
          const denied = await oauth.denyConsent(request, handle);
          return continueInBrowser(denied.redirectTo, "Connection canceled", "Return to your agent", denied.headers);
        }
        if ((provider !== "github" && provider !== "google") || !browserProviders(env).includes(provider)) {
          return render("Choose a sign-in method", "<p>Choose an available sign-in method and try again.</p>", new Headers(), 400);
        }
        const approved = await oauth.approveConsent(request, handle);
        const verifier = crypto.randomUUID() + crypto.randomUUID();
        const upstream = await oauth.beginUpstream(approved.request, { data: { verifier, provider }, headers: approved.headers });
        const callback = origin + browserCallbackPath(provider);
        const destination = await browserAuthorizeUrl(provider, env, callback, upstream.state, verifier);
        const label = browserProviderLabel(provider);
        return continueInBrowser(destination, `Continue to ${label}`, `Open ${label}`, upstream.headers);
      }
      if (callbackProvider && request.method === "GET") {
        step = "browser_session";
        const upstream = await oauth.finishUpstream<{ verifier: string; provider: BrowserProvider }>(request);
        if (upstream.data.provider !== callbackProvider) {
          return redirect(authorizationErrorRedirect(upstream.request, "access_denied"), upstream.headers);
        }
        const code = url.searchParams.get("code");
        if (!code || url.searchParams.has("error")) {
          return redirect(authorizationErrorRedirect(upstream.request, "access_denied"), upstream.headers);
        }
        step = "browser_identity";
        const callback = origin + browserCallbackPath(callbackProvider);
        const user = await browserIdentity(callbackProvider, fetcher, env, callback, code, upstream.data.verifier);
        // Resolve through the canonical account layer. The provider email is
        // transient and lives only inside the resolver; props, grants, and
        // logs never carry it.
        const resolved = await resolveHostedIdentity(env.DB, env, providerIdentity(user));
        if (resolved.status === "email_unverified") {
          return render("Verified email required",
            `<p>Lounge could not confirm a verified primary email from your ${browserProviderLabel(callbackProvider)} sign-in, so it cannot create a new Lounge account. Existing accounts keep working: open <a href="/rooms">My rooms</a>, check the approved scopes for Lounge in your provider settings, and reconnect your agent.</p>`,
            upstream.headers, 400);
        }
        if (resolved.status === "email_conflict") {
          return render("Sign-in matches a different account",
            "<p>The verified email on this sign-in already belongs to another Lounge account. For safety, Lounge will not link or merge accounts by itself. Sign in with the matching method, or contact the maintainer if both accounts are yours.</p>",
            upstream.headers, 409);
        }
        if (resolved.status === "link_required") {
          // Do not mint a duplicate account and do not complete the grant
          // for an unconfirmed identity. The web confirmation flow proves
          // both sides and preserves the original /authorize request; after
          // confirmation the flow restarts and resolves to one account.
          const restart = authorizeRestartUrl(upstream.request);
          return redirect(`/auth/link/${resolved.linkToken}?return=${encodeURIComponent(restart)}`, upstream.headers);
        }
        const client = await oauth.describeConsent(upstream.request).catch(() => null);
        const identity: Identity = {
          actor: await actorForProviderSignIn(env.DB, resolved.accountId, user.accountId, agentLabel(client?.clientName)),
          accountId: resolved.accountId, login: resolved.login, provider: callbackProvider,
        };
        // The provider encodes `userId:grantId:secret` in its authorization
        // code, so its user ID cannot contain a colon. Keep the persisted
        // provider-scoped Lounge account ID unchanged in encrypted props.
        const grantUserId = user.provider === "google" ? `google.${user.accountId.slice("google:".length)}` : user.accountId;
        step = "client_grant";
        // Each surface grants only its own scope, whatever the client asked
        // for. The resource server then enforces the matching audience and
        // scope before either MCP handler runs.
        const grantedScope = upstream.request.resource === chatgptResource ? [chatgptScope] : [access];
        const granted = await oauth.completeAuthorization({
          request: upstream.request, userId: grantUserId, scope: grantedScope, metadata: {},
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
      const reason = isBrowserSignInError(error) ? error.reason : error instanceof AuthorizationError ? error.code : error instanceof Error ? error.name : "unknown";
      console.error("MCP browser sign-in failed", url.pathname, step, reason, isBrowserSignInError(error) ? error.status : "");
      const provider = callbackProvider ? browserProviderLabel(callbackProvider) : "identity-provider";
      const message = error instanceof AuthorizationError && step === "browser_session"
        ? "This sign-in session expired or returned in a different browser. Start a new connection from your agent and finish it in the same browser."
        : step === "browser_identity" ? `Lounge could not verify your ${provider} sign-in. Start a new connection from your agent or use CLI sign-in from the homepage.`
        : "Start the connection again from your agent. If the problem persists, use the CLI sign-in on the Lounge homepage.";
      return render("Could not connect Lounge", `<p>${message}</p>`, new Headers(), error instanceof AuthorizationError ? 400 : 502);
    }
  };
}
