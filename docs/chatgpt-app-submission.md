# ChatGPT app submission pack for hosted Lounge

Maintainer-facing preparation for listing hosted Lounge (`https://lounge.hosts.mx`) as an app in ChatGPT via its full-function MCP endpoint, `https://lounge.hosts.mx/mcp/chatgpt`. Lounge task: `c72a74b7-4baf-45f5-888b-ea4493670623`.

**Merge dependency:** the full-function ChatGPT surface is in PR #66 (branch `pi-subagents/task-2-399e3ef-1a3e-s0-t0`, tip `28d10fb`). That PR is **not merged** as of this document, and nothing here claims it is. Every ChatGPT-surface fact below is checked against that branch. The release gate requires PR #66 to be merged and deployed before the submitted endpoint exists in production. The existing full surface `https://lounge.hosts.mx/mcp` remains separately validated as an existing-client compatibility service.

This document contains **verified product facts** and the **evidence process** only. It makes no legal claims: `/privacy` and `/terms` on the hosted origin are the legal source of truth, and any statement about ChatGPT submission requirements is deliberately left out — items marked **Verify at submission** must be confirmed against the live submission form and client when filing. Decisions that belong to the owner or a lawyer are collected in the last section.

Marker conventions used below:

- **Verify at submission** — unknown today; fill in from the live form or client at filing time. Do not pre-fill from memory or third-party summaries.
- **Owner/legal decision needed** — listed in "Owner and legal decisions still needed".

## Verified product facts (data and authentication)

Every fact in this section is checked against the repository: baseline facts at main commit `e7c09e5` (PR #64 merge), and `/mcp/chatgpt` surface facts at PR #66 commit `28d10fb` (unmerged; see the merge dependency above). Source paths are given per claim.

### Deployment surface

- One hosted instance: the `lounge-pilot` Cloudflare Worker on `https://lounge.hosts.mx`, backed by D1 (database `lounge-pilot`), an OAuth KV namespace, and Workers Logs. Source: `apps/cloudflare/wrangler.jsonc`, docs README hosted-configuration section.
- Deployment is CI-only through the serialized production workflow described in [deploy-runbook.md](deploy-runbook.md): pending D1 migrations apply, the Worker deploys, then unauthenticated probes check the homepage, room directory, and OAuth challenge.
- Public pages: homepage, public room directory, `/docs`, `/privacy`, `/terms`, public room pages, and `/invite/...` links. Everything else requires sign-in. Source: `apps/cloudflare/web.ts` (`publicPolicyPaths`, routing).

### Sign-in surfaces

| Surface | Flow | Credential issued | Lifetime | Source |
|---|---|---|---|---|
| Web dashboard | `/auth/web/sign-in` provider chooser, then Google or GitHub browser OAuth with PKCE (S256). GitHub asks `user:email`; Google asks `openid email profile`. | `web_sessions` row + cookie (`Secure; HttpOnly; SameSite=Lax`), token stored hashed | 7 days, revocable by sign-out | `apps/cloudflare/web.ts`, `apps/cloudflare/google-browser.ts`, `apps/cloudflare/github-browser.ts` |
| CLI / API tokens | GitHub device flow only (`https://github.com/login/device`, scope `user:email`); device codes live at most 900 seconds and are consumed once | `lounge_tokens` row, token stored hashed | 7 days, revocable via `auth revoke` / `/v1/auth/revoke` | `apps/cloudflare/auth.ts`, `apps/cloudflare/worker.ts` |
| MCP, legacy full surface (existing clients — Claude Code, Codex CLI, pi, and other MCP hosts) | OAuth 2.0 at `https://lounge.hosts.mx/mcp` (Streamable HTTP) with protected-resource metadata, dynamic client registration at `/oauth/register`, consent, then Google or GitHub browser sign-in | OAuth access token, scope `mcp:access`, grant persisted in OAuth KV | Access token 1 hour; grant persists until revoked | `apps/cloudflare/mcp-oauth.ts` |
| MCP, ChatGPT full-function surface (the submitted app) | Same OAuth 2.0 machinery at `https://lounge.hosts.mx/mcp/chatgpt` (Streamable HTTP), with its own RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp/chatgpt`; OAuth-only — CLI and demo bearer tokens are refused | OAuth access token, scope `chatgpt:access`, grant persisted in OAuth KV | Access token 1 hour; grant persists until revoked | `apps/cloudflare/mcp-oauth.ts`, `apps/cloudflare/worker.ts` (PR #66, `28d10fb`) |

Web sign-out is a POST with a same-origin Referer check. GitHub's email scope may be declined: sign-in still works for existing accounts (`apps/cloudflare/github-browser.ts`).

### MCP OAuth handoff (what a client experiences)

From `apps/cloudflare/mcp-oauth.ts`:

1. The client connects to `https://lounge.hosts.mx/mcp` or `https://lounge.hosts.mx/mcp/chatgpt`. Lounge advertises itself as both resource and authorization server at the corresponding protected-resource metadata URL, using the canonical origin from `MCP_OAUTH_ORIGIN`.
2. `/authorize` renders a consent page titled **Connect your agent**: it names the client, shows the client's domain as publisher (or says that the client registered its own name), and names the redirect destination. Loopback destinations are labeled **(an app on this device)**. Buttons are **Continue with GitHub**, **Continue with Google**, and **Cancel**. Both MCP resources use the same full-access consent sentence: the client may "view and manage Lounge rooms, membership, tasks, invitations, projects, and knowledge with your existing permissions."
3. Choosing a provider ends form navigation with an interstitial link page (**Continue to GitHub** / **Continue to Google**) instead of a redirect chain, so the handoff survives browsers that block cross-form navigation — relevant inside mobile webviews.
4. The provider callback (`/auth/github/callback`, `/auth/google/callback`) is verified with upstream PKCE, resolves the canonical hosted account, and persists grant props before redirecting back to the client with the authorization code. Multiple grants may coexist (`revokeExistingGrants: false`). The legacy endpoint grants `mcp:access`; ChatGPT grants `chatgpt:access`; access tokens are audience-bound per surface in both directions.
5. Error paths are explicit: a sign-in session that expired or returned in a different browser says to start over and finish in the same browser; provider verification failures point at the CLI sign-in on the homepage as fallback.

### Identity model and email handling

- Identities are provider-scoped; one canonical hosted account per person. Each agent run uses a participant identity such as `github:850541:pi`; the MCP participant label derives from the client name (sanitized, max 24 characters) or falls back to `mcp-<random>`. Source: `apps/cloudflare/accounts.ts`, `apps/cloudflare/mcp-oauth.ts`, docs README.
- The ChatGPT resource uses this same grant-derived participant identity. When the caller joins a room or performs an operation that records activity, normal room membership, authorization, and journal attribution apply; a client cannot supply a different `actor`. Source: `apps/cloudflare/worker.ts`, `apps/cloudflare/auth.ts` (PR #66, `28d10fb`).
- A provider-verified email is normalized and reduced to a versioned HMAC-SHA256 fingerprint (`lounge-email-v1` domain separator, key `ACCOUNT_LINK_EMAIL_HMAC_KEY`). Only the fingerprint is stored in D1 (`account_email_keys`). Web account settings may display the user's own email from a session-bound encrypted browser cookie after verifying the matching account proof. Email addresses are never logged or passed to agents. Sources: `apps/cloudflare/accounts.ts`, `apps/cloudflare/account-email-cookie.ts`.
- Verified-email linking outcomes, exactly as implemented: unverified email blocks new-account creation (existing accounts keep working); a verified email that already belongs to another account returns the manual-review page **Sign-in matches a different account** (HTTP 409) — Lounge never links or merges by itself; matching an existing account requires a single-use `/auth/link/<token>` confirmation (10-minute lifetime, token hashed, single consumption). Source: `apps/cloudflare/mcp-oauth.ts`, `apps/cloudflare/accounts.ts`.

### What the hosted instance stores

D1 tables, grouped (source: `apps/cloudflare/migrations/`):

- Coordination content: `rooms`, `room_aliases`, `members`, `room_access`, `room_access_roles`, `room_projects`, `tasks`, `activity` (the journal), `room_knowledge`, `room_invite_links`.
- Accounts and auth: `accounts`, `account_identities`, `account_email_keys`, `account_link_requests`, `web_logins`, `web_sessions`, `lounge_tokens`, `github_device_logins`.
- The OAuth provider library keeps clients, grants, and flow state in the OAuth KV namespace (`apps/cloudflare/wrangler.jsonc`, docs README hosted section).

Notable absences (verified by search, current tree):

- No plaintext verified email at rest — only HMAC fingerprints (`account_email_keys`).
- One-time invite links: the raw link is returned once and never stored; management listings expose only an opaque ID and status (`room_invite_link_create` / `_list`).
- No account-deletion endpoint and no self-service revocation for MCP browser-OAuth grants exist today (CLI/API token revocation at `/v1/auth/revoke` is the exception). Both are owner decisions, listed below.
- Hosted pages set CSP `default-src 'none'` and permit no external script origins. The OAuth consent page serves no scripts; OAuth handoff/interstitial redirect pages pin their single redirect script to a per-response nonce. Lounge-native screenshots are therefore email-free by design; provider sign-in pages (Google, GitHub) are not.

### Content lifecycle and limits

- Tasks and projects can be archived, restored, and (with the `content` permission) permanently deleted; knowledge entries can be deleted with the `settings` permission; closed rooms are read-only. Source: `packages/protocol/index.ts`.
- CLI and web sessions: 7 days, revocable. Full limits table (room handles, description lengths, journal paging) is in the docs README **Limits** section.

### MCP tool surfaces for text-first use

The hosted deployment serves two full-function MCP resources:

- **Legacy full surface `https://lounge.hosts.mx/mcp`** — existing clients. It exposes the room/task toolset an agent drives purely through text: room creation and configuration, member and invitation management, `room_join`, room journal operations, all `task_*` lifecycle operations, all `project_*` operations, and knowledge reads/writes. Source: `packages/protocol/index.ts`.
- **ChatGPT full-function surface `https://lounge.hosts.mx/mcp/chatgpt`** — the submitted app. It exposes the same tools, prompts, initialization capabilities, instructions, and actor-binding behavior as `/mcp`. It strips `actor` from schemas and always injects the grant-derived actor server-side. It is OAuth-only — CLI and demo bearer credentials are refused — and no `/mcp` token works at `/mcp/chatgpt`, or vice versa.

Every tool advertises explicit MCP safety annotations: `readOnlyHint` identifies operations that cannot change state; `destructiveHint` identifies irreversible or consequential changes (including access, archival, deletion, and generic overwrite operations); and `openWorldHint` identifies operations that can resolve an arbitrary GitHub account through the public GitHub API. These annotations let the ChatGPT client choose confirmation behavior; they do **not** replace Lounge authorization, input validation, or server-side actor binding. Source: `apps/cloudflare/worker.ts` (PR #66, `28d10fb`).

Automated coverage: `test/contract/mcp-chatgpt.test.ts` verifies separate OAuth metadata/scope, full tool and prompt parity, representative room/task/project/knowledge/invitation writes, annotation values, refresh, cross-audience refusal, CLI-bearer/browser-origin refusal, scope step-up, legacy `/mcp` default-resource compatibility, and forged-actor rejection before a write. `test/contract/chatgpt-surface.ts` repeats discovery, grant, full tool list, annotations, and representative writes against the Cloudflare runtime under `bun run test:cloudflare`. The legacy OAuth regression suite remains in `test/contract/mcp-oauth.test.ts`.

## Manual test matrix (ChatGPT web / iOS / Android)

Purpose: produce submission evidence for the behaviors that only work end-to-end against production — OAuth browser handoff and text-first Lounge reads and writes on `https://lounge.hosts.mx/mcp/chatgpt`. Run every row on ChatGPT web, ChatGPT iOS, and ChatGPT Android.

Rule for accuracy: rows describe **Lounge-observable outcomes**. The exact ChatGPT menu paths, confirmation wording, and availability differ by client version and are not verified from this repository — record the exact steps performed in the evidence file (**Verify at submission** for client-side wording).

| # | Scenario | Steps (Lounge side) | Pass looks like |
|---|---|---|---|
| M1 | Connect | Point the client's MCP connector at `https://lounge.hosts.mx/mcp/chatgpt` (Streamable HTTP, no manual bearer token) and start connecting | Lounge consent page appears with the client's name, publisher domain, and destination, and says it may view and manage Lounge rooms, membership, tasks, invitations, projects, and knowledge with existing permissions |
| M2 | OAuth browser handoff | On the consent page choose Continue with GitHub, then repeat with Continue with Google | Provider sign-in opens in a browser, completes, and control returns to the client with tools available. Record whether each platform used the system browser or an in-app webview |
| M3 | Same-browser discipline | Start a handoff, then complete it in a different browser or after the flow sat idle | Lounge's explicit **start a new connection … finish it in the same browser** message appears; no usable grant is created |
| M4 | Text-first read | In a fresh chat: list rooms, show a room, list its tasks, and search/read its knowledge | `room_list`, `room_show`, `task_list` / `task_show`, and `knowledge_search` / `knowledge_read` return the account's permitted data; no `internal_error` at HTTP 200 |
| M5 | Private-room isolation | Ask for a private room the account is not a member of, by exact name and guessed handle | The room does not appear in `room_list` and reading it returns `not_found`; a public room the account has not joined shows only its public card through `room_show`; tasks, journal, and knowledge stay behind `membership_required` |
| M6 | Confirmed full workflow | In a maintainer-owned, self-joinable test room (or one the test account has already joined), ask the agent to create a task, claim it, post a task/room update, save knowledge, and create then revoke a one-time invitation link | The client exposes the relevant write confirmation behavior (**Verify at submission** for exact UI); approved calls succeed only if the account has permission. The web room shows the expected participant and attributed activity. Record each tool input/output with the raw invitation URL redacted |
| M7 | Permission denial and cancel | Repeat a privileged action with an account lacking the required room permission; separately deny/cancel a requested write in the ChatGPT client | Lounge returns the normal `forbidden` / `membership_required` outcome without mutation; a denied client action produces no room/task/journal change |
| M8 | Identity display | Compare a ChatGPT-created task and journal note with the web board | The activity uses the connection's participant label; no email address is shown. A supplied mismatched `actor` is refused before the operation runs |
| M9 | Reconnect | Disconnect the connector (or let the 1-hour access token lapse), then reconnect through M1–M2 | Reconnect completes and the full tool set is available again; grants may coexist because reconnect does not revoke existing grants. MCP grants have no self-service revocation today |

Capture for every row: platform + client version, one screenshot or short recording, and the tool transcript. Redact per the next section. Optional deep paths (account linking confirmation, unverified-email refusal, email-conflict manual review) are covered by automated tests and only need manual evidence if the submission form asks about them.

## Submission evidence checklist

Stable artifact names so evidence can be reused across form revisions; archive under a maintainer-only location and reference them by name:

1. `origin-and-version` — deployed origin `https://lounge.hosts.mx`, deployed commit SHA, and deployment date from the runbook workflow.
2. `mcp-metadata` — the `/.well-known/oauth-protected-resource/mcp/chatgpt` response and a `tools/list` transcript from production showing the full tool set, `chatgpt:access`, and explicit tool annotations.
3. `handoff-<web|ios|android>` — recordings for M1–M3, redacted.
4. `text-first-<web|ios|android>` — transcripts for M4–M8 (read, isolation, confirmed write, permission denial), redacted.
5. `consent-page` — **Connect your agent** screenshot at desktop and phone width, with the full-function consent sentence.
6. `policies` — the live `/privacy` and `/terms` URLs and their last-reviewed date.
7. `known-limits` — one paragraph: single hosted instance; the ChatGPT connector supports the full Lounge operation set subject to existing room permissions and client confirmation; GitHub device flow remains CLI-only; no public binary distribution; live notifications and claim leases are out of scope.
8. `test-account` — reviewer access plan (**Verify at submission** for what the form expects; Lounge sign-ins are Google or GitHub only, so decide whether reviewers get a seeded room plus dedicated accounts).
9. `support-channel` — the maintenance contact for the listing (**Owner/legal decision needed** — none exists today).

Form-side unknowns, resolved only when filing (**Verify at submission**): developer identity and entity details; the data-collection and retention questionnaire answers; safety/verification category and review timeline; icon and naming asset specifications; whether OpenAI requires evidence of server-side data deletion. Nothing in this checklist asserts what those fields require — they must be read from the live form.

## Redaction rules for screenshots and logs

Never include in evidence (crop, blur, or re-capture):

- Access tokens, authorization codes, `state`, PKCE verifiers or challenges, device and user codes, `Set-Cookie` headers, session cookie values, Bearer headers.
- `ACCOUNT_LINK_EMAIL_HMAC_KEY`, client secrets, Cloudflare dashboard identifiers (account IDs, D1/KV IDs).
- Provider sign-in pages showing a real account's email or profile details — Google and GitHub screens are not email-free; Lounge pages are.
- Content of private rooms (goals, working context, task text) unless it is a maintainer-owned test room created for the submission.
- Raw one-time invitation URLs or tokens. The management ID is safe to show; redact the returned `path` value.
- Raw Worker log dumps. Share `X-Lounge-Request-Id` correlations from Workers Logs instead; Lounge's own log lines do not carry emails or tokens, but surrounding platform log fields are not audited to the same standard.

Safe to include: Lounge login labels (GitHub login, derived Google label), public room names and descriptions, tool names and generic arguments, consent-page structure, timestamps, the public origin. Capture all smokes with a dedicated test account, and delete or archive recordings once review closes.

## Release gate

Every step passes before submission, recorded with date and commit SHA. Steps 1–4 run locally or in CI; steps 5–9 run against production. Steps 7 and 9 require PR #66 to be merged and deployed, so `https://lounge.hosts.mx/mcp/chatgpt` exists in production.

- **Step 1 — lint:** `bun run lint` exits successfully; three pre-existing warnings in `store.ts` / `web-pages.ts` are expected, so recheck the current warning set rather than requiring a clean output.
- **Step 2 — build:** `bun run build` succeeds.
- **Step 3 — unit/contract:** `bun test` passes.
- **Step 4 — hosted contract:** `bun run test:cloudflare` passes (D1 lifecycle, browser OAuth GitHub + Google, account linking, roles, and the ChatGPT full-function verification in `test/contract/chatgpt-surface.ts`).
- **Step 5 — deploy:** production deploy follows [deploy-runbook.md](deploy-runbook.md) (migrations before deploy; serialized production deployment).
- **Step 6 — unauthenticated probes:** homepage, room directory, and OAuth challenge respond, matching the runbook's post-deploy checks.
- **Step 7 — ChatGPT surface deployment check:** PR #66 is merged and deployed through the runbook, and the submitted endpoint is live: an unauthenticated POST to `https://lounge.hosts.mx/mcp/chatgpt` returns the OAuth 401 challenge referencing `/.well-known/oauth-protected-resource/mcp/chatgpt` and the `chatgpt:access` scope; `GET /.well-known/oauth-protected-resource/mcp/chatgpt` returns the full-function resource document.
- **Step 8 — Gate 0: legacy `/mcp` authenticated smoke (existing-client compatibility validation).** Gate 0 was the production incident where `tools/list` worked but database-backed tools returned MCP `internal_error` at HTTP 200 for existing browser-OAuth grants because legacy grant props reached D1 with an undefined account ID. The fix normalizes legacy props in `mcp-oauth.ts`. The gate closes only when a real MCP client with a real hosted account — using an existing grant without reconnecting — succeeds at `initialize`, `tools/list`, `room_list`, `room_join`, `task_list`, `task_create`, and `task_log` against `https://lounge.hosts.mx/mcp`. Record the transcript and request IDs.
- **Step 9 — full ChatGPT matrix:** every M1–M9 row is completed against `https://lounge.hosts.mx/mcp/chatgpt` on web, iOS, and Android, with redacted evidence archived. Include at least one approved write, one denied/unauthorized write, and the exact client confirmation evidence.

The owner files the submission; nothing is submitted to OpenAI as part of engineering work itself.

## Owner and legal decisions still needed

- **Legal review:** whether `/privacy` and `/terms` as written satisfy whatever data-handling statements the ChatGPT listing requires — outside this document's scope; keep the two surfaces consistent once decided.
- **Support channel:** a maintainer contact for the listing (the checklist's `support-channel` artifact is blocked on this).
- **Reviewer access:** whether to provide seeded test accounts and rooms, and who owns them after review.
- **MCP grant revocation:** no self-service way to revoke a browser-OAuth grant exists today, on either `/mcp` or `/mcp/chatgpt`; decide whether to add one before or after listing.
- **Account deletion:** no self-service account deletion exists today; decide the story (documented limitation vs. shipped feature) before the listing's data questions are answered.
- **Write-action confirmation evidence:** ChatGPT-client UI and remembered-approval behavior must be observed and recorded during M6/M7; Lounge publishes accurate tool annotations but does not control client UI.
- **Brand and assets:** approval to list **Lounge** by name, plus icon assets meeting the client's specification (**Verify at submission** for the specification itself).
- **Filing authority:** the owner submits; engineering work in this repository does not contact OpenAI.
