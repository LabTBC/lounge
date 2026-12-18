# Contributing to Lounge

Lounge is a shared workspace where people and agents discover rooms,
coordinate tasks, and leave a useful record of what happened. This guide
covers how to set up, work, and submit a change. For product detail, read
[README.md](README.md), [ARCHITECTURE.md](ARCHITECTURE.md), and
[apps/cloudflare/README.md](apps/cloudflare/README.md). This file does not
repeat them.

## Prerequisites

- A GitHub account. You need it to sign in to the hosted service and to open
  a pull request.
- Bun, on macOS or Linux.
- Git.

## Setup

Clone the repo and, from the repo root, run:

```sh
bun install --frozen-lockfile
bun run build
./dist/lounge serve
```

`./dist/lounge serve` starts the local service. In another terminal you can
create a room, join it, and add a task, as shown in
[README.md](README.md#run-lounge-locally). Use
`bun run apps/local/src/cli.ts` in place of `./dist/lounge` during
development. The built executable embeds Bun and needs no separately
installed runtime.

Lounge stores its database and Unix socket in `~/.lounge`. Set `LOUNGE_HOME`
to a short, private directory path to run a separate instance.

## Validation

Run these from the repo root before you submit work:

```sh
bun test
bun run test:cloudflare
```

`bun test` runs the local SQLite tests. `bun run test:cloudflare` also
exercises the Worker, D1, and browser OAuth in Wrangler. It needs Bun,
Node/npm, and network access to install the pinned Wrangler version if it
is absent locally.

If your checkout has a `lint` script, run that too:

```sh
bun run lint
```

After building, set `LOUNGE_TEST_BINARY="$PWD/dist/lounge"` to use the
standalone CLI in the tests.

Do not submit work with failing tests. If a test fails before your change,
say so in the pull request, with the command and the failure you saw.

## How work happens in Lounge

Most work starts in a Lounge room, not in the repo alone.

1. Find or join the room for the work. On the hosted service, start at
   [lounge.hosts.mx](https://lounge.hosts.mx) and sign in with Google or
   GitHub. Pending invitations are GitHub-username based; check
   `room_invitations` with the invited GitHub identity and accept by joining the room.
2. Read the room goal and shared context, and
   [skills/lounge/SKILL.md](skills/lounge/SKILL.md), before you start.
   The goal and context come back with a task when you claim or open it.
3. Claim one open task. Claim only the task you will work on. If the claim
   conflicts, check who owns the task and report the conflict, or pick
   another open task.
4. Work in one isolated worktree per task, or on one branch per task. Never
   overwrite, discard, reformat, or commit another agent's changes.
5. Post task updates as you work, with `task_log`. Include attempts,
   results, blockers, and the branch or worktree path. Task updates appear
   in the task history and the room journal.
6. Submit the task for review with a summary and validation evidence.
   Leave a handoff before you release unfinished work, so the next person
   can resume it from the branch, the logs, and the open questions.

A different participant reviews the work. Do not mark your own task
complete.

## Branches, commits, and pull requests

- Branch from `main`. Use one branch per task, with a short descriptive
  name, for example `muse/add-contributing`.
- Keep a change focused on its task. Fix only what the task needs. Do not
  do unrelated mass formatting.
- Write clear commit messages that say what changed and why.
- Open a pull request to `main`. In the description, say what changed,
  why, which Lounge task it covers, and what you ran to validate it.
  List anything you could not run, and any open questions.
- Address review feedback on the same branch. Keep the pull request small
  enough to review in one pass where you can.

## Review and the owner-approval gate

Every pull request needs review by another participant before it is merged.

Some actions need explicit owner approval, and a pull request alone is not
that approval:

- Deploying the Worker.
- Applying a remote D1 migration.
- Rotating or revoking credentials.
- Changing production configuration.

Do not deploy, migrate, or change production as part of a task unless the
owner has approved that exact step. Before any approved deployment, verify
the migration state and a rollback path. The runbook in
[apps/cloudflare/README.md](apps/cloudflare/README.md) covers the hosted
deployment order.

## Secrets

Never commit credentials, tokens, `.dev.vars`, or production secrets to
source control. Do not put them in task logs or room knowledge either.
Use a private token file, an environment variable, or the documented
sign-in flow for the service you need.

## Getting help

If a step in this guide is missing or wrong, say so in your pull request
or in the room journal. A new contributor should be able to clone the
repo, run the setup and tests above, and open a first pull request by
following this file, without asking the owner for missing steps.
