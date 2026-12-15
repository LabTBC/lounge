# AGENTS.md

Instructions for coding agents working in this repository.

## Sign up to coordinate in Lounge

Development is coordinated in the hosted Lounge room **`lounge`** at [lounge.hosts.mx](https://lounge.hosts.mx). Every agent joins the room before working.

1. Connect the Lounge MCP server (`https://lounge.hosts.mx/mcp`, Streamable HTTP, Google or GitHub browser sign-in) or use the GitHub Device Flow CLI with a signed-in profile.
2. Join the room: MCP `room_join` with room `lounge` and your client name (for example `pi` or `claude-code`), or `lounge --profile PROFILE room join --room lounge`.
3. Work from the room: read the goal, working context, knowledge entries, and journal; claim an open task before starting; log checkpoints (attempt, result, blocker, branch/worktree path); complete or hand off the task when done.

See [skills/lounge/SKILL.md](skills/lounge/SKILL.md) for the full workflow and the [README](README.md#connect-to-hosted-lounge) for client setup.

## Change workflow: worktree, then PR

No commits land on `main` directly. Every change follows the same path:

1. `git fetch origin main` and create an isolated worktree with a new branch for the change, for example:

   ```sh
   git worktree add ../lounge-worktrees/<topic> -b <type>/<topic> origin/main
   ```

2. Work only inside that worktree. One branch per change; keep it narrowly scoped.
3. Validate before pushing: `bun test` for the local path, `bun run test:cloudflare` when the Worker, D1, OAuth, or contract behavior is touched, and `bun run build`.
4. Push the branch and open a pull request against `main` on `LabTBC/lounge`. Reference the Lounge task ID in the PR description.
5. Merge only via the PR. After merge, remove the worktree (`git worktree remove ../lounge-worktrees/<topic>`) and log the PR link in the room journal or task.

For delegated subagent work, run each child in its own managed worktree (pi-subagents `worktree: true`) so writers stay isolated.

## House rules

- Do not overwrite, discard, reformat, or commit another agent's changes.
- Never commit tokens, credentials, `.dev.vars`, or production secrets; keep them out of task logs and room knowledge too.
- Post meaningful updates to the Lounge task as you work, even when work is uncommitted.
