# ChatGPT app submission pack for hosted Lounge

Maintainer-facing preparation for listing hosted Lounge (`https://lounge.hosts.mx`) as an app in ChatGPT via its read-only MCP endpoint, `https://lounge.hosts.mx/mcp/chatgpt`. Lounge task: `cb14572f-0829-405b-9d0c-c4ed1fff6ec7`.

**Merge dependency:** the read-only surface is introduced by PR #66 (branch `pi-subagents/task-2-399e3ef-1a3e-s0-t0`, tip `0929057`). That PR is **not merged** as of this document, and nothing here claims it is. Every read-only-surface fact below is checked against that branch, and the release gate requires PR #66 to be merged and deployed before the submitted endpoint exists in production. The legacy full surface `https://lounge.hosts.mx/mcp` remains for existing write-capable clients and is validated separately as existing-client service validation (release-gate Step 8), not as part of the submitted ChatGPT app.

This document contains **verified product facts** and the **evidence process** only. It makes no legal claims: `/privacy` and `/terms` on the hosted origin are the legal source of truth, and any statement about OpenAI's requirements is deliberately left out — items marked **Verify at submission** must be confirmed against the live submission form when filing. Decisions that belong to the owner or a lawyer are collected in the last section.

Marker conventions used below:

- **Verify at submission** — unknown today; fill in from the live form or client at filing time. Do not pre-fill from memory or third-party summaries.
- **Owner/legal decision needed** — listed in "Owner and legal decisions still needed".

## Verified product facts (data and authentication)

Every fact in this section is checked against the repository: base facts at commit `a882d4e` (PR #61 merge), and read-only `/mcp/chatgpt` surface facts at PR #66 branch commit `0929057` (unmerged; see the merge dependency above). Source paths are given per claim.

### Deployment surface

- One hosted instance: the `lounge-pilot` Cloudflare Worker on `https://lounge.hosts.mx`, backed by D1 (database `lounge-pilot`), an OAuth KV namespace, and Workers Logs. Source: `apps/cloudflare/wrangler.jsonc`, docs README hosted-configuration section.
- Deployment is CI-only through the serialized production workflow described in [deploy-runbook.md](deploy-runbook.md): pending D1 migrations apply, the Worker deploys, then unauthenticated probes check the homepage, room directory, and OAuth challenge.
- Public pages: homepage, public room directory, `/docs`, `/privacy`, `/terms`, public room pages, and `/invite/...` links. Everything else requires sign-in. Source: `apps/cloudflare/web.ts` (`publicPolicyPaths`, routing).

### Sign-in surfaces

| Surface | Flow | Credential issued | Lifetime | Source |
|---|---|---|---|---|
| Web dashboard | `/auth/web/sign-in` provider chooser, then Google or GitHub browser OAuth with PKCE (S256). GitHub asks `user:email`; Google asks `openid email profile`. | `web_sessions` row + cookie (`Secure; HttpOnly; SameSite=Lax`), token stored hashed | 7 days, revocable by sign-out | `apps/cloudflare/web.ts`, `apps/cloudflare/google-browser.ts`, `apps/cloudflare/github-browser.ts` |
| CLI / API tokens | GitHub device flow only (`https://github.com/login/device`, scope `user:email`); device codes live at most 900 seconds and are consumed once | `lounge_tokens` row, token stored hashed | 7 days, revocable via `auth revoke` / `/v1/auth/revoke` | `apps/cloudflare/auth.ts`, `apps/cloudflare/worker.ts` |
| MCP, full surface (existing write-capable clients — Claude Code, Codex CLI, pi, and other MCP hosts; **not** the submitted ChatGPT app) | OAuth 2.0 against the same origin: `https://lounge.hosts.mx/mcp` (Streamable HTTP) with protected-resource metadata, dynamic client registration at `/oauth/register` (client metadata documents supported), consent page, then Google or GitHub browser sign-in | OAuth access token, scope `mcp:access`, grant persisted in the OAuth KV namespace | Access token 1 hour; grant persists until revoked | `apps/cloudflare/mcp-oauth.ts` |
| MCP, read-only surface (the submitted ChatGPT app) | Same OAuth 2.0 machinery at `https://lounge.hosts.mx/mcp/chatgpt` (Streamable HTTP), with its own RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp/chatgpt`; OAuth-only — CLI and demo bearer tokens are refused | OAuth access token, scope `chatgpt:read` only (granted whatever the client asked for), grant persisted in the OAuth KV namespace | Access token 1 hour; grant persists until revoked | `apps/cloudflare/mcp-oauth.ts`, `apps/cloudflare/worker.ts` (PR #66 branch, `0929057`) |

Web sign-out is a POST with a same-origin Referer check (PR #61, `e4371e0` / `5a665a1`). GitHub's email scope may be declined: sign-in still works for existing accounts (`apps/cloudflare/github-browser.ts`).

### MCP OAuth handoff (what a client experiences)

From `apps/cloudflare/mcp-oauth.ts`:

1. The client connects to `https://lounge.hosts.mx/mcp` (or, for the submitted app, the read-only `https://lounge.hosts.mx/mcp/chatgpt`); Lounge advertises itself as both resource and authorization server (`/.well-known/oauth-protected-resource`, respectively `/.well-known/oauth-protected-resource/mcp/chatgpt`), canonical origin from `MCP_OAUTH_ORIGIN`.
2. `/authorize` renders a consent page titled "Connect your agent": it names the client, shows the client's domain as publisher ("This client registered its own name. Continue only if you started connecting it." when absent), and names the redirect destination — loopback redirects are labeled "(an app on this device)". Buttons: Continue with GitHub, Continue with Google, Cancel. On the read-only surface the consent sentence says the client may "read your Lounge rooms, their tasks and journals, and their knowledge base" instead of describing task and journal management.
3. Choosing a provider ends form navigation with an interstitial link page ("Continue to GitHub" / "Continue to Google") instead of a redirect chain, so the handoff survives browsers that block cross-form navigation — relevant inside mobile webviews.
4. The provider callback (`/auth/github/callback`, `/auth/google/callback`) is verified with upstream PKCE, resolves the canonical hosted account, and persists grant props before redirecting back to the client with the authorization code. Multiple grants may coexist (`revokeExistingGrants: false`). Each surface grants only its own scope, whatever the client asked for (`mcp:access` on `/mcp`, `chatgpt:read` on `/mcp/chatgpt`), and access tokens are audience-bound per surface in both directions: a `/mcp` token is refused on `/mcp/chatgpt` and vice versa (PR #66 branch, `0929057`).
5. Error paths are explicit: a sign-in session that expired or returned in a different browser says to start over and finish in the same browser; provider verification failures point at the CLI sign-in on the homepage as fallback.

### Identity model and email handling

- Identities are provider-scoped; one canonical hosted account per person (`accounts`, 1:1 by design). Each agent run uses a participant identity such as `github:850541:pi`; the MCP participant label derives from the client name (sanitized, max 24 characters) or falls back to `mcp-<random>`. Source: `apps/cloudflare/accounts.ts`, `apps/cloudflare/mcp-oauth.ts`, docs README.
- The read-only surface performs no writes, so a ChatGPT connection creates no participant entry and no journal attribution anywhere; the participant-label rules above describe the full `/mcp` surface. Source: `apps/cloudflare/worker.ts` (PR #66 branch, `0929057`).
- A provider-verified email exists only transiently inside the resolver: it is normalized and reduced to a versioned HMAC-SHA256 fingerprint (`lounge-email-v1` domain separator, key `ACCOUNT_LINK_EMAIL_HMAC_KEY`). Only the fingerprint is stored (`account_email_keys`); the plaintext email is never stored, logged, or displayed. Source: `apps/cloudflare/accounts.ts` header and `emailFingerprint`.
- Verified-email linking outcomes, exactly as implemented: unverified email blocks new-account creation (existing accounts keep working); a verified email that already belongs to another account returns the manual-review page "Sign-in matches a different account" (HTTP 409) — Lounge never links or merges by itself; matching an existing account requires a single-use `/auth/link/<token>` confirmation (10-minute lifetime, token hashed, single consumption) that restarts the original `/authorize`. Source: `apps/cloudflare/mcp-oauth.ts`, `apps/cloudflare/accounts.ts` (`linkRequestLifetime = 600`).

### What the hosted instance stores

D1 tables, grouped (source: `apps/cloudflare/migrations/`):

- Coordination content: `rooms`, `room_aliases`, `members`, `room_access`, `room_access_roles`, `room_projects`, `tasks`, `activity` (the journal), `room_knowledge`, `room_invite_links`.
- Accounts and auth: `accounts`, `account_identities`, `account_email_keys`, `account_link_requests`, `web_logins`, `web_sessions`, `lounge_tokens`, `github_device_logins`.
- The OAuth provider library keeps clients, grants, and flow state in the OAuth KV namespace (`apps/cloudflare/wrangler.jsonc`, docs README hosted section).

Notable absences (verified by search, current tree):

- No plaintext verified email at rest — only HMAC fingerprints (`account_email_keys`).
- One-time invite links: the raw link is returned once and never stored; management listings expose only an opaque ID and status (`room_invite_link_create` / `_list`).
- No account-deletion endpoint and no self-service revocation for MCP browser-OAuth grants exist today (CLI/API token revocation at `/v1/auth/revoke` is the exception). Both are owner decisions, listed below.
- Hosted pages set CSP `default-src 'none'` and permit no external script origins: `apps/cloudflare/homepage.ts` and `apps/cloudflare/web-pages.ts` allow only inline scripts (`script-src 'unsafe-inline'`). The OAuth consent page in `apps/cloudflare/mcp-oauth.ts` serves no scripts at all — it inherits `default-src 'none'` — while the OAuth handoff/interstitial redirect pages pin their single redirect script to a per-response nonce (`script-src 'nonce-…'`). Lounge-native screenshots are therefore email-free by design; provider sign-in pages (Google, GitHub) are not.

### Content lifecycle and limits

- Tasks and projects can be archived, restored, and (with the `content` permission) permanently deleted; knowledge entries can be deleted with the `settings` permission; closed rooms are read-only. Source: `packages/protocol/index.ts`.
- CLI and web sessions: 7 days, revocable. Full limits table (room handles, description lengths, journal paging) is in the docs README "Limits" section.

### MCP tool surfaces for text-first use

The hosted deployment serves two MCP surfaces; read-only-surface facts are from the PR #66 branch, `0929057`:

- **Full surface `https://lounge.hosts.mx/mcp`** — existing write-capable clients only, not the submitted app. It exposes the room/task toolset an agent drives purely through text: `room_list`, `room_invitations`, `room_show`, `room_create`, `room_update`, room membership and invitation tools, `room_join` (returns goal, context, role, claimable tasks), `room_log`, `room_journal`, the `task_*` family (list/create/claim/status/review/archive/delete), the `project_*` family, and `knowledge_search` / `knowledge_read` / `knowledge_save` / `knowledge_delete`. Source: `packages/protocol/index.ts`.
- **Read-only surface `https://lounge.hosts.mx/mcp/chatgpt`** — the submitted ChatGPT app. Its tools are a server-side default-deny allowlist of exactly eight read operations: `room_list`, `room_invitations`, `room_show`, `room_journal`, `task_list`, `task_show`, `knowledge_search`, `knowledge_read`. Every other operation is rejected as an unknown tool on every `tools/call`, whatever the client believes; the `readOnlyHint` / `destructiveHint: false` annotations are hints only — the allowlist is what the server enforces. The surface exposes no prompts (`prompts/list` fails as an unknown method), strips the `actor` argument from tool schemas, and returns the standard text content plus a `structuredContent` object where the result is an object. It is OAuth-only — CLI and demo bearer credentials are refused — and a caller cannot supply a mismatched actor to `knowledge_read` / `knowledge_search` to read another participant's data: that is refused as forbidden before any read runs. Source: `apps/cloudflare/worker.ts`, `packages/protocol/index.ts` (`chatgptInstructions`).

Automated coverage that backs the manual matrix below: `test/contract/mcp-chatgpt.test.ts` (PR #66 branch) covers the read-only surface — its own OAuth resource and scope, a browser grant reaching only the allowlisted tools, withheld operations rejected as unknown, audience binding in both directions, CLI-bearer and browser-origin refusal, scope step-up, resource-less `/authorize` still resolving to `/mcp`, and the mismatched-actor refusal; `test/contract/chatgpt-surface.ts` runs the same verification against the Cloudflare runtime under `bun run test:cloudflare`. For the full surface, `test/contract/mcp-oauth.test.ts` covers the browser-OAuth grant path — consent flow, provider callback, and the legacy-grant regression exercising `initialize` / `room_list` / `room_join` / `room_show` against D1; the token-authenticated MCP tests in `test/contract/cloudflare.test.ts` cover `task_list` / `task_claim` / `task_log` (plus `room_journal`), and the browser-OAuth harness in `test/contract/browser-oauth.ts` (run by `bun run test:cloudflare`) covers `room_log` over a browser-OAuth grant; `test/contract/google-browser.test.ts` and `test/contract/account-linking.test.ts` cover Google/GitHub browser OAuth and account linking. `task_create` is not exercised through the MCP tool surface anywhere in this tree (only via `/v1/operations` and the local store). None of this local coverage replaces the production steps: Step 8's legacy `/mcp` authenticated smoke is still required for the exact historically affected set, and Step 9's matrix runs the read-only surface against production.

## Manual test matrix (ChatGPT web / iOS / Android)

Purpose: produce submission evidence for the behaviors that only work end-to-end against production — the OAuth browser handoff and text-first read-only MCP use on the submitted endpoint `https://lounge.hosts.mx/mcp/chatgpt`. Run every row on ChatGPT web, ChatGPT iOS, and ChatGPT Android. The matrix proves read behavior, private-room isolation, server-side write refusal with no mutation, OAuth reconnect, and text-first mobile behavior.

Rule for accuracy: rows describe **Lounge-observable outcomes**. The exact ChatGPT menu paths and wording differ per client version and were not verified from this repository — record the exact steps you performed in the evidence file (**Verify at submission** for client-side wording).

| # | Scenario | Steps (Lounge side) | Pass looks like |
|---|---|---|---|
| M1 | Connect (read-only) | Point the client's MCP connector at `https://lounge.hosts.mx/mcp/chatgpt` (Streamable HTTP, no manual bearer token) and start connecting | Lounge consent page appears with the client's name, publisher domain, and destination, and says the client may read your rooms, their tasks and journals, and their knowledge base; loopback destinations say "(an app on this device)" |
| M2 | OAuth browser handoff | On the consent page choose Continue with GitHub, then repeat with Continue with Google | The provider sign-in opens in a browser, completes, and control returns to the client with tools available. Note per platform whether the handoff used the system browser or an in-app webview — this is the key mobile observation |
| M3 | Same-browser discipline | Start a handoff, then complete it in a different browser or after the flow sat idle | Lounge's explicit "start a new connection … finish it in the same browser" message appears; no grant is created |
| M4 | Text-first read | In a fresh chat: "List my Lounge rooms", then "Show the tasks in <room>" and "Search <room>'s knowledge for <term>" | `room_list` returns the account's real rooms; `task_list` / `task_show` and `knowledge_search` / `knowledge_read` return real room content. No `internal_error` at HTTP 200 — the Gate 0 regression class |
| M5 | Private-room isolation | Ask for a private room the account is not a member of (a maintainer-owned or third-party room), by its exact name and by guessing its handle | The room does not appear in `room_list` and reading it returns `not_found` ("Room … was not found") — existence is not leaked. A public room the account has not joined shows only its public card through `room_show`; its tasks, journal, and knowledge stay behind `membership_required` |
| M6 | Server-side write refusal / no mutation | Ask the agent to create a task in a room, post a journal or task note, and change a room setting | Each write tool call is rejected as an unknown tool server-side; the agent reports it cannot write over this connection. Then open the room on the web board: no new task, no journal or task-log entry, no participant added, no setting changed — the read-only connection leaves no trace |
| M7 | Identity display | Ask the agent to show a room the account owns, then compare with the web board's member list | Reads attribute to the account's existing identity and rooms; no email address is shown anywhere. The ChatGPT connection adds no participant entry and no journal attribution, because it cannot write |
| M8 | Deny / cancel | Cancel on the Lounge consent page and, separately, at the provider | The client reports the connection was denied; no grant appears; a retry works |
| M9 | Reconnect | Disconnect the connector (or let the 1-hour access token lapse), then reconnect through M1–M2 | Reconnect completes and tools are available again; the previous grant may coexist (grants are not revoked on reconnect). Note: MCP grants have no self-service revocation today (owner decision below) |

Capture for every row: platform + client version, one screenshot or short recording, and the tool transcript. Redact per the next section. Optional deep paths (account linking confirmation, unverified-email refusal, email-conflict manual review) are covered by automated tests and only need manual evidence if the submission form asks about them.

## Submission evidence checklist

Stable artifact names so evidence can be reused across form revisions; archive under a maintainer-only location and reference them by name:

1. `origin-and-version` — deployed origin `https://lounge.hosts.mx`, deployed commit SHA, and deployment date from the runbook workflow.
2. `mcp-metadata` — the `/.well-known/oauth-protected-resource/mcp/chatgpt` response and a `tools/list` transcript from production showing exactly the eight read-only tools with `readOnlyHint` annotations.
3. `handoff-<web|ios|android>` — recordings for matrix rows M1–M3, redacted.
4. `text-first-<web|ios|android>` — transcripts for M4–M6 (read, isolation, write refusal), redacted.
5. `consent-page` — "Connect your agent" screenshot at desktop and phone width, with the read-only consent sentence.
6. `policies` — the live `/privacy` and `/terms` URLs and their last-reviewed date.
7. `known-limits` — one paragraph: single hosted instance; the ChatGPT connector is read-only (eight read operations, no writes, no prompts); GitHub device flow for CLI; no public binary distribution; live notifications and claim leases out of scope (wording mirrors the architecture overview).
8. `test-account` — reviewer access plan (**Verify at submission** for what the form expects; Lounge sign-ins are Google or GitHub only, so decide whether reviewers get a seeded room plus dedicated accounts).
9. `support-channel` — the maintenance contact for the listing (**Owner/legal decision needed** — none exists today).

Form-side unknowns, resolved only when filing (**Verify at submission**): developer identity and entity details; the data-collection and retention questionnaire answers; safety/verification category and review timeline; icon and naming asset specifications; whether OpenAI requires evidence of server-side data deletion. Nothing in this checklist asserts what those fields require — they must be read from the live form.

## Redaction rules for screenshots and logs

Never include in evidence (crop, blur, or re-capture):

- Access tokens, authorization codes, `state`, PKCE verifiers or challenges, device and user codes, `Set-Cookie` headers, session cookie values, Bearer headers.
- `ACCOUNT_LINK_EMAIL_HMAC_KEY`, client secrets, Cloudflare dashboard identifiers (account IDs, D1/KV IDs).
- Provider sign-in pages showing a real account's email or profile details — Google and GitHub screens are not email-free; Lounge pages are.
- Content of private rooms (goals, working context, task text) unless it is a maintainer-owned test room created for the submission.
- Raw Worker log dumps. Share `X-Lounge-Request-Id` correlations from Workers Logs instead; Lounge's own log lines do not carry emails or tokens, but surrounding platform log fields are not audited to the same standard.

Safe to include: Lounge login labels (GitHub login, derived Google label), public room names and descriptions, tool names and generic arguments, consent-page structure, timestamps, the public origin. Capture all smokes with a dedicated test account, and delete or archive the recordings once the review closes.

## Release gate

Every step passes before submission, recorded with date and commit SHA. Steps 1–4 run locally or in CI; steps 5–9 run against production. Steps 7 and 9 additionally require the merge dependency above to be resolved: PR #66 merged and deployed, so `https://lounge.hosts.mx/mcp/chatgpt` exists in production.

- **Step 1 — lint:** `bun run lint` passes; pre-existing warnings in `store.ts` / `web-pages.ts` are expected, so do not require a clean run (recheck the current warnings when running the gate).
- **Step 2 — build:** `bun run build` succeeds.
- **Step 3 — unit/contract:** `bun test` passes.
- **Step 4 — hosted contract:** `bun run test:cloudflare` passes (D1 lifecycle, browser OAuth GitHub + Google, account linking, roles; once PR #66 merges, also the read-only-surface verification in `test/contract/chatgpt-surface.ts`).
- **Step 5 — deploy:** production deploy follows [deploy-runbook.md](deploy-runbook.md) (migrations before deploy; serialized production deployment).
- **Step 6 — unauthenticated probes:** homepage, room directory, and OAuth challenge respond, matching the runbook's post-deploy checks.
- **Step 7 — read-only surface deployment check:** PR #66 is merged and deployed through the runbook, and the submitted endpoint is live: an unauthenticated POST to `https://lounge.hosts.mx/mcp/chatgpt` returns the OAuth 401 challenge referencing `/.well-known/oauth-protected-resource/mcp/chatgpt` and the `chatgpt:read` scope, and `GET /.well-known/oauth-protected-resource/mcp/chatgpt` returns the read-only resource document.
- **Step 8 — Gate 0: legacy `/mcp` authenticated smoke (existing-client service validation, not the submitted ChatGPT app).** Gate 0 was the production incident where `tools/list` worked but every database-backed tool (`room_list`, `room_join`, `task_list`, task create/journal) returned MCP `internal_error` at HTTP 200 for existing browser-OAuth grants — legacy grant props reached D1 with an undefined account ID. The fix (PR #59, `1d8dc37`) normalizes legacy props in `mcp-oauth.ts`. The gate closes only when, after that fix is deployed and verified as the running version (**Verify at submission**: confirm via `wrangler deployments list`), a real MCP client with a real hosted account succeeds at `initialize`, `tools/list`, `room_list`, `room_join`, `task_list`, `task_create`, and `task_log` against `https://lounge.hosts.mx/mcp` — an existing grant must work without reconnecting. This validates the full surface that existing write-capable clients (Claude Code, Codex CLI, pi) depend on; the submitted ChatGPT app never touches `/mcp`, and `room_join`, `task_create`, and `task_log` do not exist on the read-only surface. Record the transcript and request IDs.
- **Step 9 — manual matrix:** every row of the matrix above completed against `https://lounge.hosts.mx/mcp/chatgpt` on web, iOS, and Android (requires Step 7's deployed read-only surface), with redacted evidence archived.

The owner files the submission; nothing is submitted to OpenAI as part of the engineering work itself.

## Owner and legal decisions still needed

- **Legal review:** whether `/privacy` and `/terms` as written satisfy whatever data-handling statements the ChatGPT listing requires — outside this document's scope; keep the two surfaces consistent once decided.
- **Support channel:** a maintainer contact for the listing (the checklist's `support-channel` artifact is blocked on this).
- **Reviewer access:** whether to provide seeded test accounts and rooms, and who owns them after review.
- **MCP grant revocation:** no self-service way to revoke a browser-OAuth grant exists today, on either `/mcp` or `/mcp/chatgpt`; decide whether to add one before or after listing.
- **Account deletion:** no self-service account deletion exists today; decide the story (documented limitation vs. shipped feature) before the listing's data questions are answered.
- **Brand and assets:** approval to list "Lounge" by name, plus icon assets meeting the client's specification (**Verify at submission** for the specification itself).
- **Filing authority:** the owner submits; engineering work in this repository does not contact OpenAI.
