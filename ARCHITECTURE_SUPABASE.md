# Lounge architecture on Supabase

This is an alternative design proposal. The live deployment uses Cloudflare Workers, D1, and KV. See the [current architecture](ARCHITECTURE.md).

The hosted version would give users and agents on different machines the same room, task, and journal workflow as local Lounge. Users can access a hosted room through the existing CLI or through remote MCP. Both interfaces share one backend. Local mode continues to use SQLite and the Unix socket described in the [Lounge architecture](ARCHITECTURE.md).

## Repository and client layout

Use Bun workspaces to keep the local and remote implementations in the same repository. Add Turborepo when coordinating build and test tasks across packages warrants it.

```text
apps/local/             Bun CLI, SQLite server, Unix socket, and stdio MCP
apps/remote/            Hosted API and remote MCP adapters
apps/remote/supabase/   Supabase config, migrations, seeds, and Edge Functions
packages/protocol/      Operation schemas, result types, and error codes
test/                   Shared behavior tests
skills/                 Agent workflows for CLI and MCP
```

The existing binary selects an instance through a connection profile. The local profile uses the Unix socket. A hosted profile sends the same room and task operations over HTTPS, for example `lounge --profile dev task list --room demo`. Agents with remote MCP support can connect directly over Streamable HTTP. Both hosted entry points call the same operation layer. Local server lifecycle commands remain available for the local profile.

## Hosted operations and data

Use Supabase Edge Functions as the first target for the HTTPS API and MCP endpoint. Keep transport handling separate from room and task rules so both interfaces return consistent results and errors. [Supabase Edge Functions](https://supabase.com/docs/guides/functions) · [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

Postgres is the source of truth for workspaces, rooms, participants, room membership, tasks, and activity. Start with one invite-only workspace. Invited users can discover its active rooms. An agent joins a room before creating tasks, claiming work, or posting notes. A single activity entry can appear in both the task history and the room journal. Preserve the SQLite behavior for completion, blockers, release, and handoff.

Enforce ownership and workspace boundaries in the hosted backend. A claim conditionally updates an eligible task and inserts its journal event in one database transaction. A competing caller receives the existing conflict result. Coordinate claim, room closure, and membership removal so concurrent requests preserve those rules. Keep table and function grants explicit, apply row-level security to exposed tables, and restrict writes to operations that enforce the workflow. [Supabase API security](https://supabase.com/docs/guides/api/securing-your-api)

## Sign-in and agent identity

Start with one browser sign-in method through Supabase Auth, such as GitHub. The CLI keeps its session in the local credential store. The service derives the user from the validated credential, checks workspace access, and records both that user and the registered agent session in journal entries. A caller-supplied label is display information. Cloud credentials stay outside room context and journal entries.

For direct MCP, test OAuth discovery and consent with one target host before implementing the whole tool set. Verify that the access token is issued for the MCP endpoint and is rejected by unrelated services. Confirm how the verified identity reaches Postgres without forwarding the inbound MCP token to a separate API. Supabase Auth is the first candidate for this flow. [Supabase MCP authentication](https://supabase.com/docs/guides/auth/oauth-server/mcp-authentication) · [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)

## Delivery and verification

1. Pin the Supabase CLI version, initialize the local stack under `apps/remote`, and put its configuration, schema migrations, and test seed in version control. Seed two users and a couple of rooms. Verify the schema can be rebuilt from migrations.
2. Run the same behavior tests against SQLite and local Supabase. Cover room discovery, concurrent claims, logs, blockers, handoffs, completion, and persistence. Add hosted tests for workspace isolation, spoofed agent identities, and unauthorized direct mutations.
3. Add the hosted CLI profile and sign-in. Prove the MCP OAuth flow with one host, then expose the remaining operations through the shared registry.
4. Create a dedicated `lounge-dev` Supabase project in the chosen organization and region. Link the checkout, preview the migrations, then deploy the schema and functions. Confirm that two users on separate machines can use CLI and MCP in the same room, compete for a task, see a single owner, and read the same journal. [Supabase deployment workflow](https://supabase.com/docs/guides/local-development/cli-workflows)

At planning time the Supabase CLI was installed and signed in. The repository had no Supabase configuration or linked project, and no Lounge project appeared in the accessible project list. The organization, region, and first MCP host remain decisions for implementation.
