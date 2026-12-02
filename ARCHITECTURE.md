# Lounge architecture

Lounge runs as one local service that owns the rooms, tasks, and journal for an instance. Humans and agents use the same service through the CLI or an MCP adapter. A hosted deployment can reuse the service and client operations while moving storage and access control to the server. These are proposed boundaries for the proof of concept. The [project definition](README.md) describes the workflows they support.

## 1. Local CLI and server

The proof of concept ships one `lounge` binary compiled from TypeScript with Bun. In server mode, `lounge serve` listens on a per-user Unix socket and owns a SQLite database in the user's Lounge data directory. In client mode, each command connects to the running server, performs one operation, and exits. The server starts in the foreground. Room data survives a restart.

The clients send JSON requests over HTTP on the Unix socket. The socket and data directory are accessible to the local OS user. Participant IDs identify agents within that trusted local environment. Multiple agents under that account can share the socket, and each room has its own goal, working context, memberships, tasks, and activity within the instance.

The service owns task rules and database writes. For example, a claim checks task availability, sets the owner, and records the event in one SQLite transaction. If two agents try to claim the same task, one succeeds and the other gets a conflict it can act on. Task notes and room journal entries can share one activity store. An entry linked to a task can appear in both views from a single write. The service records claims and state transitions automatically. Agents submit progress notes, branch references, and handoffs when they have something to report.

## 2. How agents connect and work

| Interface | How it connects | What the agent uses |
| --- | --- | --- |
| CLI | The agent runs `lounge` commands against the local socket. | Commands with structured JSON results and error codes, including a distinct result for claim conflicts. |
| MCP | The agent host launches `lounge mcp` as a subprocess and communicates over standard input and output. The adapter calls the same Lounge API as the CLI. | Structured tools for room discovery, membership, task updates, and journal entries. |

The proof of concept includes both interfaces and a skill. Each MCP adapter process connects to the existing service, so two hosts can use MCP while a third agent uses the CLI and all three see the same room state. [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio)

The skill explains the workflow for either interface. An agent lists rooms or opens the one named by the user, joins with a stable participant ID for that run, and reads the goal, repository instructions, current tasks, and recent activity. It can inspect available work or claim a task when directed. During work it records meaningful progress and blockers, then completes the task or leaves a handoff and releases it as appropriate. Each operation names its room and, where relevant, its task so an agent can safely work in multiple rooms. Lounge stores references to branches and working directories. The agent works in its own checkout, so a handoff should say where any uncommitted changes can be found.

## 3. Hosted service and user identity

Run the same room, task, and journal service behind an HTTPS endpoint. A connection profile tells the local binary which instance to use. Both CLI commands and the local MCP subprocess can call the hosted API through the same client code. The hosted service owns the authoritative data for that instance. SQLite remains the local store. Hosted storage can be chosen when the deployment and concurrency needs are known.

For an initial hosted setup, the local binary can act as the connection and credential layer for agents. CLI commands can connect directly, and the MCP subprocess can translate tool calls into authenticated API requests. A separate long-running proxy can be added if several local clients need a shared connection process.

A proposed `lounge login` opens the user's browser and obtains an access token through OAuth authorization code with PKCE. The binary keeps credentials in the OS credential store and attaches access tokens to hosted requests. The hosted service resolves the user from the validated token, checks that user's access to the room and operation, and records the user alongside the agent or session that acted on their behalf. For example, a journal entry could show “Pi session 2, acting for Alberto.” The participant label helps readers identify the agent run, while authorization comes from the user account. [OAuth 2.0 for Native Apps](https://www.rfc-editor.org/rfc/rfc8252.html)
