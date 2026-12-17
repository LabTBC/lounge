# Automated Cloudflare deployment runbook

The repository uses Cloudflare's supported external CI/CD path: GitHub Actions runs the pinned Wrangler CLI against the existing production Worker. A merge to `main` automatically starts the delivery workflow; it does **not** use Cloudflare Workers Builds. The Worker and its D1 database are named `lounge-pilot` and deploy from the `pilot` Wrangler environment in `apps/cloudflare/wrangler.jsonc`; those names are historical and are kept unchanged so existing commands and scripts keep working.

## What runs

1. **Every pull request** runs `bun run check:workflows`, `bun test`, `bun run test:cloudflare`, and `bun run build`. It has no Cloudflare credentials.
2. **Every push to `main`** runs the same validation job first.
3. When validation succeeds, GitHub starts one serialized production deployment. It packages the Worker, applies pending D1 migrations, deploys `lounge-pilot`, then probes the public homepage, room directory, and OAuth challenge.

The deployment job is restricted to `push` events on `main`, so a pull request cannot access deployment credentials. The job uses the GitHub `production` environment. Deployment protection rules configured on that environment pause the automatic run before secrets are released; without a required-reviewer rule, it proceeds automatically after the merge.

## One-time repository setup

Complete these steps before merging the workflow. The repository cannot safely create GitHub environment rules or Cloudflare tokens from source control.

1. Create the GitHub environment **`production`** for `LabTBC/lounge`.
   - Restrict deployment branches to `main`.
   - Add an owner approval rule if deployments require human approval after every merge.
   - Add `CLOUDFLARE_API_TOKEN` as an **environment secret**.
   - Add `CLOUDFLARE_ACCOUNT_ID` as an **environment variable**. It is not a credential, but keeping it in the environment prevents accidental cross-account deployment.
2. Create a dedicated Cloudflare API token for this workflow, scoped to the Lounge account and the existing `lounge-pilot` Worker/D1 database. Do not use a user-wide global API key.
   - The token needs Worker edit/deploy access and D1 edit access for remote migrations.
   - Because `wrangler.jsonc` manages `lounge.hosts.mx` as a custom domain, grant Zone → Workers Routes → Write for that zone when the deployment may update the route.
   - Keep the token out of source, shell history, task logs, and pull requests. Rotate it by replacing the GitHub environment secret.
4. Optional, after review: set the `ACCOUNT_LINK_EMAIL_HMAC_KEY` Worker secret (`wrangler secret put ACCOUNT_LINK_EMAIL_HMAC_KEY --env pilot`) to enable verified-email account linking. Until the secret exists, the deployed Worker keeps the pre-linking behavior: fingerprints stay empty, no email matching happens, and GitHub/Google sign-ins remain separate accounts. The secret is a random value of at least 16 characters; rotating it invalidates stored fingerprints, so collect them in one maintenance window and record the rotation.
3. Turn on branch protection for `main`.
   - Require pull requests and disallow direct pushes, so a `main` push represents a reviewed merge.
   - Require the **`Validate and deploy Cloudflare / Validate`** check to pass.
   - Require current-branch review and dismiss stale approvals when practical.

`main` was not branch-protected when this workflow was prepared. Until protection is configured, a direct push can bypass pull-request review and still trigger the automatic deployment.

## Migration policy

The delivery workflow runs this command before deploying code:

```sh
npx --yes wrangler@4.170.0 d1 migrations apply lounge-pilot --remote --env pilot --force
```

Only commit migrations that are reviewed, forward-compatible, and safe to apply before the new Worker version is live. Use expand/contract migrations: add compatible structures first, deploy code that tolerates both schemas, backfill separately, and remove obsolete structures only in a later change. Do not put destructive data rewrites or irreversible schema changes into the automatic path. Migration `0018` (account linking) is additive: it creates the canonical account tables, backfills one account per stored identifier without rewriting any legacy column, and is safe to apply before the linking-aware Worker is live; the code behaves identically without the new tables only until the next deploy, so migrations and the deploy stay in the same workflow run as designed.

Wrangler captures a D1 backup before applying migrations. If one migration fails, Wrangler leaves the previous successful migration applied and the Worker deploy step does not run. A D1 backup is not a license to treat schema changes as reversible: Worker rollbacks do not restore D1 data or schema.

## Deployment safeguards

- `needs: validate` enforces validation before migrations or deployment.
- The deployment concurrency group is `lounge-pilot-production` with cancellation disabled. A newer merge waits rather than interrupting a migration or live deployment.
- `--keep-vars` preserves dashboard-managed variables such as OAuth configuration. Secrets are preserved by Wrangler independently.
- `--strict` rejects conflicting remote changes instead of silently overwriting them.
- The smoke check uses only public endpoints: `/` must return HTML, `/v1/public/rooms` must return JSON, and `/mcp` must return the expected OAuth `401` challenge. It never uses a production credential.

## Failure and recovery

| Failure point | Result | Operator action |
| --- | --- | --- |
| Validation fails | No migration or deployment runs. | Fix the pull request and merge a new validated commit. |
| D1 migration fails | Worker deployment does not run; Wrangler retains the prior successful migration state. | Stop further merges, inspect the migration and D1 backup, then ship a forward fix. |
| Worker deployment fails | The new Worker version is not promoted. | Inspect the GitHub log and Cloudflare deployment details; resolve configuration drift or token scope before rerunning. |
| Smoke check fails | A new Worker version may already be live. | Freeze new deployments, inspect the live endpoint and Workers logs, then roll back code if needed. |

For a code-only rollback from a trusted, authenticated workstation or recovery workflow:

```sh
cd apps/cloudflare
npx --yes wrangler@4.170.0 rollback --env pilot --message "Reason for rollback" --yes
```

Use the Cloudflare Worker deployments view to select the known-good version if Wrangler asks for one. After rollback, rerun the three public smoke checks and record the incident. Do not attempt to roll back D1 by reverting a migration file; write and review a forward repair migration instead.

## Local validation

Run the same checks before opening a pull request:

```sh
bun install --frozen-lockfile
bun run check:workflows
bun test
bun run test:cloudflare
bun run build
```

The workflow policy checker verifies that pull requests remain credential-free, deployments remain serialized and main-only, migration ordering remains intact, action revisions remain pinned, and the smoke check covers the public service contract.
