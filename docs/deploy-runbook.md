# Deploy runbook: Lounge pilot on Cloudflare

This runbook is the single place that says how a Lounge change reaches
production (`https://lounge.hosts.mx`). It covers the deploy trigger,
approvals, migration sequencing, secrets boundaries, verification, and
the rollback path. Change it only by pull request, and record any
change to the trigger or the approval gate here.

## What "production" is

- Worker: `lounge-pilot`, in `apps/cloudflare/wrangler.jsonc`,
  `env.pilot`, route `lounge.hosts.mx`.
- Database: D1 `lounge-pilot`, database id
  `b53ea55c-b35a-4d82-a30f-03d038cc7cd5` (see `wrangler.jsonc`).
- Wrangler: pinned to `4.170.0` in the workflows and in
  `apps/cloudflare/README.md`. Do not drift the version silently.

## Deploy trigger: manual only

There is **no automatic deploy on merge**. Merging a pull request to
`main` runs CI validation only (`.github/workflows/ci.yml`:
`bun install --frozen-lockfile`, lint if a lint script exists,
`bun test`, `scripts/validate-workflows.py`, `bun run build`).
It cannot deploy.

A deploy happens only when the owner starts it by hand:

1. GitHub repo > Actions > **Deploy to production** > **Run workflow**.
2. Fill in the inputs (see below).
3. Approve the run when GitHub asks for the `production`
   environment. The migrate and deploy jobs both pause for that
   approval. No approval, no migration, no deploy.

### Workflow inputs

| Input | Meaning |
| --- | --- |
| `ref` | Git ref to deploy. Default `main`. Use a commit SHA to redeploy a known-good version (see Rollback). |
| `migrations_reviewed` | Must be `yes`. The dispatcher confirms they ran `wrangler d1 migrations list --remote --env pilot` and reviewed the pending migrations. The workflow refuses to run if this is not `yes`. |
| `apply_migrations` | `yes` applies pending D1 migrations before deploying; `no` deploys without touching the database. Choose `yes` only after reviewing the migration diff in the merged PR. |
| `reason` | Why this deploy is happening (release note or PR link). Required, so the run is auditable. |

## Pipeline order

The workflow (`.github/workflows/deploy.yml`) runs, in order:

1. **Validate.** Same checks as CI, on the chosen ref. No secrets,
   no deploy. If this fails, nothing else runs.
2. **Migrate** (only if `apply_migrations` is `yes`). After the
   production environment approval, it lists pending migrations,
   applies them with
   `wrangler d1 migrations apply lounge-pilot --remote --env pilot`,
   then lists again. The before and after lists are in the run log.
3. **Deploy.** After the production environment approval, it runs
   `wrangler deploy --env pilot`. One deploy runs at a time:
   the workflow sets `concurrency: production-deploy` with
   `cancel-in-progress: false`, so a second run waits instead of
   interrupting a live deploy.
4. **Smoke.** It checks `https://lounge.hosts.mx/` and
   `https://lounge.hosts.mx/v1/public/rooms` respond with HTTP 200,
   retrying the homepage three times. If smoke fails, the run is
   marked failed; follow the failure procedure below.

## Approvals

- The GitHub environment named `production` must have **required
  reviewers**, and the owner must be one of them. Set this up in
  repo Settings > Environments > production > Required reviewers.
  Until that is configured, do not treat a deploy as approved:
  an environment with no reviewers would not pause the run.
- The owner approves twice in effect: once by starting the run
  with `workflow_dispatch`, and once by approving the `production`
  environment when GitHub pauses the migrate/deploy jobs.
- A pull request review is not a deploy approval. Approving a PR
  merges code; it does not deploy it.

## D1 migration sequencing

- Migrations live in `apps/cloudflare/migrations/` and run in
  filename order. Never edit a migration that has already run in
  production; add a new corrective migration instead.
- Before any deploy with a new migration, the reviewer must read
  the migration diff in the merged PR and confirm it is safe to
  run against live data (no destructive `DROP`, no data loss).
- Apply migrations **before** deploying the Worker, so the code
  that runs never sees a database older than it expects.
- Migrations are forward-only. There is no automatic rollback of
  a migration. If a migration is wrong, stop, do not deploy, and
  write a corrective migration in a new PR.

## Secrets boundaries

- The workflows use two secrets, both stored as GitHub
  **environment secrets on `production`**, never as repository
  secrets and never in source:
  - `CLOUDFLARE_API_TOKEN`: a Cloudflare API token with only
    Workers Scripts Edit and D1 Edit for this account, plus the
    minimum read access Wrangler needs. It is the only credential
    that can deploy or migrate.
  - `CLOUDFLARE_ACCOUNT_ID`: the Cloudflare account id.
- No secret is printed in logs. Wrangler receives the token only
  through the environment.
- If a token is ever exposed, revoke it in Cloudflare, create a
  new least-privilege token, update the `production` environment
  secret, and record the rotation in the room journal.
- Future work: replace the API token with Cloudflare OIDC
  (GitHub `id-token`), so no long-lived token is stored at all.
  That is a follow-up, not part of this workflow.

## Verification after a deploy

After the smoke job passes, the person who dispatched the run
should check, by hand:

1. Open `https://lounge.hosts.mx/` and confirm the homepage loads.
2. Sign in, open **My rooms**, and confirm rooms and tasks load.
3. If the release changed MCP behaviour, ask an MCP client to
   list rooms (`room_list`) against `https://lounge.hosts.mx/mcp`.

If any of these fail, treat the deploy as failed and follow the
failure procedure below.

## Failure, rollback, and manual recovery

### If validation fails

Nothing was deployed and nothing was migrated. Fix the failure
in a new PR, merge it, and dispatch a fresh deploy run. Do not
re-run the failed run blindly.

### If migration fails

Stop. Do not deploy the Worker against a half-migrated database.

1. Read the migration log in the failed run.
2. Check the live migration state:
   `wrangler d1 migrations list lounge-pilot --remote --env pilot`
3. Fix the migration in a new PR (a new corrective migration if
   the bad one already ran; a corrected file only if it never ran).
4. Dispatch a fresh deploy run.

### If deploy fails

The old Worker version is still serving until a deploy succeeds,
so the site is usually still up on the previous version. Read the
Wrangler output, fix the cause in a new PR if it is a code problem,
and dispatch a fresh run. Do not edit the Worker in the Cloudflare
dashboard as a fix; that hides the change from the repo.

### If smoke fails after a deploy

The new Worker is live but unhealthy. Roll back first, diagnose
second:

1. Roll back the Worker to the previous version:
   `wrangler rollback --env pilot`
   (run from `apps/cloudflare`, with the same Cloudflare
   credentials), or dispatch the deploy workflow again with
   `ref` set to the last known-good commit SHA and
   `apply_migrations` set to `no`.
2. Confirm the smoke checks pass again on the rolled-back version.
3. Diagnose the bad release in a new PR. Never roll back a D1
   migration by hand; if the bad release included a migration,
   write a corrective migration instead.

### If the run is stuck waiting for approval

A run waiting on the `production` environment is safe to leave
or to cancel. Cancelling a run that is waiting does nothing to
production. Cancelling a run that is mid-deploy does not undo
the deploy; follow the rollback steps above instead.

## Enabling automatic deploy on merge (later, not now)

Automatic deploy on merge is deliberately **not** enabled by this
task. To enable it later, the owner must, in one PR, and with the
change recorded here:

1. Change `deploy.yml` to trigger on `push` to `main` as well as
   `workflow_dispatch`.
2. Confirm the `production` environment has required reviewers,
   so every push still pauses for approval before migrating or
   deploying.
3. Confirm the smoke checks and rollback path have been exercised
   at least once by hand.

Until all three are done, a merge must never deploy by itself.
