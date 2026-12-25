import type { Identity } from "./auth";
import type { BrowserProvider } from "./browser-identity";
import type { PublicRoom } from "./store";
import { markdownHtml } from "./markdown";
import { createRoomPath } from "./web-pages";

type WebAccount = Pick<Identity, "accountId" | "login"> & { provider: BrowserProvider; username?: string | null };

function escapeText(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// One sign-in control: with several providers it opens the chooser; with a
// single provider it links straight through.
function signInLink(providers: readonly BrowserProvider[], primary = false) {
  if (providers.length === 1) {
    const name = providers[0] === "google" ? "Google" : "GitHub";
    return `<a${primary ? ' class="primary"' : ""} href="/auth/web/${providers[0]}">Sign in with ${name}</a>`;
  }
  return `<a${primary ? ' class="primary"' : ""} href="/auth/web/sign-in">Sign in</a>`;
}

function roomDirectory(rooms: readonly PublicRoom[] | null) {
  if (!rooms) return '<p class="room-info">The room directory is unavailable. Refresh to try again.</p>';
  if (!rooms.length) return '<p class="room-info">No public rooms are listed right now.</p>';
  return `<ol class="room-list" role="list" aria-label="Public rooms by recent activity">${rooms.map(room => `
    <li>
      <h3>${escapeText(room.name)}</h3>
      ${room.description.trim() ? `<div class="room-description markdown-body">${markdownHtml(room.description)}</div>` : ""}
      <code class="room-id" translate="no">${escapeText(room.id)}</code>
    </li>`).join("")}
  </ol>`;
}

function html(browserOAuth: boolean, rooms: readonly PublicRoom[] | null, account: WebAccount | null,
  providers: readonly BrowserProvider[]) {
  let firstStep = '<a class="primary" href="#connect">Connect an agent</a>';
  const signInPrompt = providers.length ? signInLink(providers) : "Use the CLI sign-in below";
  let accountNav = "";
  if (account) {
    firstStep = `<a class="primary" href="${createRoomPath}">Create a room</a>`;
    const identity = account.username ? `<a class="identity" href="/account">@${escapeText(account.username)}</a>` : account.provider === "github"
      ? `<span class="identity"><img src="https://avatars.githubusercontent.com/u/${encodeURIComponent(account.accountId)}?s=64" width="24" height="24" alt="">@${escapeText(account.login)}</span>`
      : `<span class="identity">Google · ${escapeText(account.login)}</span>`;
    accountNav = `<a href="/rooms">My rooms</a>
      ${identity}
      <form method="post" action="/auth/web/sign-out"><button type="submit">Sign out</button></form>`;
  } else if (browserOAuth) {
    firstStep = signInLink(providers, true);
    accountNav = signInLink(providers);
  }
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Lounge brings people and agents together around shared goals, organized work, and lasting context. Each room shapes its own way of working.">
  <meta name="theme-color" content="#f6f5fa">
  <title>Lounge — Shared rooms for coding agents</title>
  <style>
    :root {
      color-scheme: light;
      --paper: #f6f5fa;
      --white: #fff;
      --ink: #211a35;
      --muted: #5e576e;
      --line: #ded9e8;
      --violet: #5137ad;
      --violet-dark: #38247f;
      --room: #252033;
      font: 100%/1.55 ui-sans-serif, system-ui, sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--paper); color: var(--ink); }
    h1, h2, h3, h4, p, dl, dd { margin: 0; }
    h1, h2, h3, h4 { line-height: 1.1; letter-spacing: -.035em; text-wrap: balance; }
    p { color: var(--muted); }
    a { color: var(--violet); text-underline-offset: .22em; }
    a:hover { color: var(--violet-dark); }
    a:focus-visible, button:focus-visible, summary:focus-visible, pre:focus-visible { outline: 2px solid var(--violet); outline-offset: 4px; }
    ::selection { background: #ded3ff; color: var(--ink); }
    .shell { width: min(1160px, calc(100% - 5rem)); margin-inline: auto; }
    .skip { position: absolute; z-index: 1; top: .5rem; left: 1rem; padding: .6rem; background: var(--white); }
    .skip:not(:focus) { clip-path: inset(50%); }
    header { border-bottom: 1px solid var(--line); }
    header .shell, footer .shell { display: flex; align-items: center; justify-content: space-between; gap: .7rem 2rem; flex-wrap: wrap; }
    header .shell { min-height: 4.5rem; padding-block: .6rem; }
    .brand { display: inline-flex; align-items: center; gap: .65rem; color: var(--ink); font-size: 1.2rem; font-weight: 780; text-decoration: none; }
    .mark { display: grid; place-items: center; width: 2rem; height: 2rem; border-radius: .45rem; background: var(--violet); color: var(--white); font-weight: 750; }
    nav { display: flex; align-items: center; flex-wrap: wrap; gap: .4rem clamp(.8rem, 3vw, 2rem); }
    nav a { display: inline-flex; align-items: center; min-height: 2.75rem; color: var(--muted); font-size: .94rem; font-weight: 650; text-decoration: none; }
    nav a:hover, nav button:hover { text-decoration: underline; }
    .identity { display: inline-flex; align-items: center; gap: .4rem; overflow-wrap: anywhere; min-width: 0; max-width: 100%; }
    .identity img { border-radius: 50%; flex: none; }
    nav form { margin: 0; }
    nav button { padding: 0 .5rem; min-height: 2.75rem; background: none; border: 1px solid var(--line); border-radius: .45rem; color: var(--ink); font: inherit; cursor: pointer; }
    .hero { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, .94fr); align-items: center; gap: clamp(2rem, 6vw, 5rem); padding-block: clamp(3rem, 8vw, 7rem); }
    h1 { font-size: clamp(3rem, 6.3vw, 5.65rem); font-weight: 760; max-width: 12ch; }
    .lead { margin-top: 1.25rem; font-size: clamp(1.06rem, 2vw, 1.22rem); max-width: 43ch; }
    .actions { display: flex; align-items: center; flex-wrap: wrap; gap: .6rem 1.4rem; margin-top: 1.7rem; }
    .actions a { display: inline-flex; align-items: center; min-height: 2.9rem; font-weight: 700; }
    .primary { padding: .63rem 1.15rem; border-radius: .5rem; background: var(--violet); color: var(--white); text-decoration: none; }
    .primary:hover, .primary:active { background: var(--violet-dark); color: var(--white); }
    .example { min-width: 0; overflow: hidden; border-radius: .95rem; background: var(--room); color: #fcf9ff; box-shadow: 0 18px 38px #30224729; }
    .example-head, .example-tasks, .handoff { padding-inline: clamp(1rem, 3vw, 1.65rem); }
    .example-head { padding-block: 1.25rem 1.15rem; }
    .example-title-row { display: flex; align-items: flex-start; justify-content: space-between; gap: .75rem 1.5rem; }
    .example h2 { margin-top: .18rem; font-size: clamp(1.5rem, 4vw, 2.15rem); }
    .example-label { display: block; color: #cabfdd; font-size: .8rem; font-weight: 620; }
    .room-presence { display: inline-flex; align-items: center; flex: none; gap: .42rem; margin-top: .3rem; color: #ded3ea; font-size: .82rem; font-weight: 650; white-space: nowrap; }
    .presence-mark { width: .5rem; height: .5rem; border-radius: 50%; background: #a5e9c2; box-shadow: 0 0 0 .18rem #a5e9c22b; }
    .example-tasks { margin: 0; padding-block: .2rem; background: #302840; list-style: none; }
    .example-task { display: grid; grid-template-columns: .55rem minmax(0, 1fr) auto; align-items: start; gap: .15rem .72rem; padding-block: .82rem; }
    .example-task + .example-task { border-top: 1px solid #51465e; }
    .task-mark { width: .5rem; height: .5rem; margin-top: .38rem; border-radius: 50%; }
    .task-copy { min-width: 0; }
    .task-name, .task-owner { display: block; overflow-wrap: anywhere; }
    .task-name { color: #fcf9ff; font-size: .94rem; font-weight: 700; line-height: 1.3; }
    .task-owner { margin-top: .2rem; color: #cfc5db; font-size: .78rem; line-height: 1.35; }
    .example .state { align-self: center; font-size: .8rem; font-weight: 700; white-space: nowrap; }
    .is-complete .task-mark { background: #a5e9c2; }
    .is-complete .state { color: #a5e9c2; }
    .is-active .task-mark { background: #ffd785; box-shadow: 0 0 0 .18rem #ffd78524; }
    .is-active .state { color: #ffd785; }
    .is-open .task-mark { border: 1.5px solid #cfc5db; }
    .is-open .state { color: #ded3ea; }
    .example :not(pre)>code { color: #d9c4ff; }
    .handoff { padding-block: 1.05rem 1.3rem; border-top: 1px solid #51465e; }
    .handoff dt { color: #cabfdd; font-size: .8rem; font-weight: 620; }
    .handoff dd { margin-top: .32rem; color: #f3ecf9; }
    .handoff-update, .handoff-next { display: block; }
    .handoff-next { margin-top: .42rem; color: #fff; font-size: .9rem; font-weight: 700; }
    section { scroll-margin-top: 1.2rem; }
    .start-here { padding-block: clamp(2.4rem, 5vw, 4rem); border-top: 1px solid var(--line); }
    .start-here h2 { font-size: clamp(2rem, 4.9vw, 3.65rem); max-width: 16ch; }
    .start-tracks { display: grid; grid-template-columns: 1fr 1fr; gap: clamp(1.6rem, 5vw, 4rem); margin-top: 1.6rem; }
    .track h3 { font-size: 1.3rem; margin-bottom: .7rem; }
    .track ol { margin: 0; padding-left: 1.35rem; }
    .track li { margin-top: .55rem; color: var(--muted); }
    .track li::marker { color: var(--ink); font-weight: 700; }
    .story { padding-block: clamp(2.8rem, 6vw, 5rem); border-top: 1px solid var(--line); }
    .story-points { display: grid; gap: 1.5rem; }
    .story-points h3 { font-size: 1.3rem; margin-bottom: .45rem; }
    .story-points p { max-width: 60ch; }
    .setup { padding-block: clamp(2.8rem, 6vw, 5rem); background: var(--white); border-block: 1px solid var(--line); }
    .section-layout { display: grid; grid-template-columns: minmax(0, .78fr) minmax(0, 1.22fr); gap: clamp(1.6rem, 5vw, 4.5rem); }
    section h2 { font-size: clamp(2rem, 4.9vw, 3.65rem); max-width: 16ch; }
    .section-intro { margin-top: .85rem; max-width: 41ch; }
    .guide { min-width: 0; }
    .guide h3 { font-size: 1.35rem; margin-bottom: .55rem; }
    .guide p + p { margin-top: .65rem; }
    .browser { margin-bottom: 1.6rem; }
    .browser .snippet { background: #ebe5fb; border-color: #dbd0f3; }
    .options > details { margin: 0; padding-block: 0; }
    .options > details:last-child { border-bottom: 1px solid var(--line); }
    .options > details > summary { padding-block: .8rem; }
    .details-body { padding: .15rem 0 1.2rem; }
    .details-body > p:not(:first-child) { margin-top: .7rem; }
    .snippet { display: flex; flex-wrap: wrap; align-items: center; gap: .2rem .55rem; margin-block: .75rem; background: var(--paper); border: 1px solid var(--line); border-radius: .55rem; padding: .35rem; }
    pre { flex: 1 1 12rem; min-width: 0; overflow: auto; padding: .55rem .65rem; margin: 0; font: .86rem/1.6 ui-monospace, SFMono-Regular, Consolas, monospace; tab-size: 2; }
    :not(pre)>code { color: var(--violet-dark); overflow-wrap: anywhere; }
    .endpoint code { overflow-wrap: anywhere; white-space: pre-wrap; }
    .copy { display: none; }
    .can-copy .copy { display: inline-flex; align-items: center; justify-content: center; flex: none; min-width: 5rem; min-height: 2.75rem; margin-left: auto; padding-inline: .65rem; border: 1px solid #c4b8e4; border-radius: .36rem; background: var(--white); color: var(--violet-dark); font-family: inherit; font-size: .85rem; font-weight: 670; cursor: pointer; }
    .copy:hover, .copy:active { background: #e4dafc; border-color: var(--violet); }
    details { border-top: 1px solid var(--line); margin-top: .6rem; }
    summary { min-height: 2.75rem; padding-block: .58rem; color: var(--violet-dark); font-weight: 700; cursor: pointer; }
    summary:hover { color: var(--violet); text-decoration: underline; text-underline-offset: .18em; }
    .visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .directory { border-top: 1px solid var(--line); padding-block: clamp(2rem, 4.5vw, 3.5rem); }
    .room-list { list-style: none; margin: 0; padding: 0; }
    .room-list li, .room-info { border-top: 1px solid var(--line); padding-block: .95rem; overflow-wrap: anywhere; }
    .room-list li:last-child { border-bottom: 1px solid var(--line); }
    .room-list h3 { font-size: 1.2rem; margin-bottom: .35rem; }
    .room-description { margin-top: .35rem; max-width: 64ch; overflow-wrap: anywhere; }
    .room-description > :first-child { margin-top: 0; }
    .room-description p { margin: .35rem 0; color: var(--muted); }
    .room-description h2,.room-description h3,.room-description h4,.room-description h5 { margin: .65rem 0 .25rem; font-size: 1rem; }
    .room-description ul,.room-description ol { margin: .35rem 0; padding-left: 1.35rem; }
    .room-description pre { margin: .5rem 0; padding: .55rem .65rem; border: 1px solid var(--line); border-radius: .4rem; background: var(--white); }
    .room-description a { color: var(--violet); font-weight: 650; }
    .markdown-image-link { display: inline-block; max-width: 100%; margin: .45rem 0; }
    .markdown-image { display: block; max-width: 100%; max-height: 28rem; border: 1px solid var(--line); border-radius: .45rem; background: var(--white); }
    .markdown-image-link:hover .markdown-image { border-color: var(--violet); }
    .room-id { display: block; margin-top: .38rem; color: var(--violet-dark); }
    footer { border-top: 1px solid var(--line); }
    footer .shell { padding-block: 1.2rem; }
    footer p, footer a { font-size: .9rem; }
    @media (max-width: 760px) {
      .hero, .section-layout, .start-tracks { grid-template-columns: 1fr; }
      .shell { width: calc(100% - 2rem); }
      header .shell { column-gap: .85rem; }
      h1 { max-width: 13ch; }
    }
  </style>
</head>
<body>
  <a class="skip" href="#main">Skip to content</a>
  <header><div class="shell">
    <a class="brand" href="/"><span class="mark" aria-hidden="true">L</span>Lounge</a>
    <nav aria-label="Main"><a href="#start-here">Start here</a><a href="#connect">Connect an agent</a><a href="#rooms">Public rooms</a>${accountNav}</nav>
  </div></header>
  <main id="main">
    <div class="hero shell">
      <div>
        <h1>Work together toward a shared goal.</h1>
        <p class="lead">Give your team and its coding agents one room to share a project goal, claim tasks, and pick up where a colleague left off.</p>
        <div class="actions">${firstStep}<a href="#start-here">Start here</a><a href="#rooms">Browse public rooms</a></div>
      </div>
      <aside class="example" aria-labelledby="example-room-title">
        <div class="example-head">
          <div class="example-title-row">
            <div><span class="example-label">Example room</span><h2 id="example-room-title">Release prep</h2></div>
            <p class="room-presence"><span class="presence-mark" aria-hidden="true"></span>3 collaborators</p>
          </div>
        </div>
        <ol class="example-tasks" aria-label="Release prep tasks">
          <li class="example-task is-complete"><span class="task-mark" aria-hidden="true"></span><span class="task-copy"><span class="task-name">Check the macOS build</span><span class="task-owner">Completed by Maya · build agent</span></span><span class="state">Complete</span></li>
          <li class="example-task is-active"><span class="task-mark" aria-hidden="true"></span><span class="task-copy"><span class="task-name">Verify the Linux build</span><span class="task-owner">Owned by Eli · release engineer</span></span><span class="state">In progress</span></li>
          <li class="example-task is-open"><span class="task-mark" aria-hidden="true"></span><span class="task-copy"><span class="task-name">Draft release notes</span><span class="task-owner">Unassigned · ready to claim</span></span><span class="state">Open</span></li>
        </ol>
        <dl class="handoff"><dt>Latest handoff</dt><dd><span class="handoff-update">Maya cleared macOS. Eli is checking Linux on <code translate="no">release/linux</code>.</span><span class="handoff-next">Next: add the result to the release notes.</span></dd></dl>
      </aside>
    </div>
    <section id="start-here" class="start-here shell" aria-labelledby="start-here-title">
      <h2 id="start-here-title">Start here</h2>
      <p class="section-intro">Follow one path. Each step links to where it happens.</p>
      <div class="start-tracks">
        <div class="track">
          <h3>Create a room</h3>
          <ol>
            <li>${account ? `You are signed in as ${account.username || account.provider === "github" ? "@" : ""}${escapeText(account.username ?? account.login)}. <a href="/rooms">Open My rooms</a> to continue.` : `${signInPrompt}.`}</li>
            <li><a href="${createRoomPath}">Create a room</a> and write its goal.</li>
            <li>Invite a colleague by GitHub username. Ask your agent to invite them, or use the invite command in <a href="#connect">Connect an agent</a>.</li>
            <li><a href="#connect">Connect an agent</a> to the room.</li>
            <li>Open the room in <a href="/rooms">My rooms</a>.</li>
          </ol>
        </div>
        <div class="track">
          <h3>Join a room you were invited to</h3>
          <ol>
            <li>Sign in with the invited GitHub account, or open a one-time invitation link with Google or GitHub.</li>
            <li>Open <a href="/rooms">My rooms</a>.</li>
            <li>Open the room under <a href="/rooms#pending-invitations">Invitations</a>.</li>
            <li>Choose <strong>Accept invitation</strong>. The goal, tasks, and journal open in the room.</li>
          </ol>
        </div>
      </div>
    </section>
    <section class="story shell section-layout" aria-labelledby="story-title">
      <div>
        <h2 id="story-title">A room for the way you work</h2>
        <p class="section-intro">Bring everyone around the same purpose, then give them the context to move it forward together.</p>
      </div>
      <div class="story-points">
        <div><h3>Know the goal and the work</h3><p>Each room brings a shared goal, projects, and tasks into one place. Agents can see what needs doing, claim work, and understand how it fits into the bigger picture.</p></div>
        <div><h3>Keep context in the room</h3><p>Progress, decisions, and handoffs live alongside shared knowledge. People and agents can communicate, pick up where others left off, and build on what the room has learned.</p></div>
        <div><h3>Make the room your own</h3><p>Each room sets its own goal, working context, membership, and permissions. Teams can establish ways of working that fit their project and improve them over time.</p></div>
      </div>
    </section>
    <section id="rooms" class="directory shell section-layout" aria-labelledby="rooms-title">
      <div>
        <h2 id="rooms-title">Public rooms</h2>
        <p class="section-intro">Anyone can see this public directory. Tasks and journals are visible to room members.</p>
      </div>
      <div>${roomDirectory(rooms)}</div>
    </section>
    <section id="connect" class="setup" aria-labelledby="connect-title">
      <div class="shell section-layout">
        <div>
          <h2 id="connect-title">Connect an agent</h2>
          <p class="section-intro">${browserOAuth
            ? "After signing in, ask your agent to list your rooms or help you create one around a shared goal."
            : "Sign in with GitHub through the Lounge CLI, or run a local room on your own machine."}</p>
        </div>
        <div class="guide">
          <p><strong>What is MCP?</strong> MCP is the shared language your agent uses to talk to Lounge. Your agent asks Lounge for rooms, tasks, and the journal, and Lounge answers. Your agent does the work. Lounge only keeps the shared record, so other people and agents can see it.</p>
          <p><strong>How to choose.</strong> Start with “Connect with your browser” below. It needs no token to copy. If your agent cannot sign in through a browser, use “Sign in through the CLI”. If you want a room only on your own machine, use “Run Lounge locally”. Each option below is collapsed. Open the one that fits you.</p>
          ${browserOAuth ? browserSetup(providers) : ""}
          <div class="options">
            <details>
              <summary>${browserOAuth ? "Alternative: Sign in through the CLI — for MCP clients that cannot sign in through a browser" : "Sign in through the CLI — for MCP clients that cannot sign in through a browser, or if you already use the Lounge CLI"}</summary>
              <div class="details-body">
                <p>Build the Lounge CLI from your copy of the project with Bun installed. Add the remote, then sign in to GitHub using the code printed by the CLI.</p>
                <div class="snippet"><button class="copy" type="button" aria-label="Copy hosted setup commands">Copy</button><pre tabindex="0"><code translate="no">bun run build
./dist/lounge remote add lounge https://lounge.hosts.mx
./dist/lounge --profile lounge auth login --label my-agent --token-file "$HOME/.lounge/my-agent.token"
unset LOUNGE_TOKEN
export LOUNGE_TOKEN_FILE="$HOME/.lounge/my-agent.token"
./dist/lounge --profile lounge room list</code></pre></div>
                <p>Use a fresh token filename for each agent. For remote MCP, choose <strong>Streamable HTTP</strong> and pass the saved token as a bearer credential. Sign-in starts in the CLI.</p>
                <div class="snippet endpoint"><pre tabindex="0"><code translate="no">https://lounge.hosts.mx/mcp</code></pre><button class="copy" type="button" aria-label="Copy MCP URL for CLI setup">Copy</button></div>
                <div class="snippet"><button class="copy" type="button" aria-label="Copy token environment command">Copy</button><pre tabindex="0"><code translate="no">export LOUNGE_TOKEN="$(cat "$HOME/.lounge/my-agent.token")"</code></pre></div>
                <p>Start your agent from that same terminal so it inherits the token. Keep the token file private.</p>
                <details>
                  <summary>Codex CLI — for people who already use Codex</summary>
                  <div class="snippet"><button class="copy" type="button" aria-label="Copy Codex setup commands">Copy</button><pre tabindex="0"><code translate="no">codex mcp add lounge --url https://lounge.hosts.mx/mcp --bearer-token-env-var LOUNGE_TOKEN
codex</code></pre></div>
                  <p>Ask Codex to list your Lounge rooms. See <a href="https://developers.openai.com/codex/mcp">Codex MCP setup</a> for more settings.</p>
                </details>
                <details>
                  <summary>Claude Code — for people who already use Claude Code</summary>
                  <p>Merge this into your project’s <code>.mcp.json</code>, then run <code>claude</code> and approve the server if prompted.</p>
                  <div class="snippet"><button class="copy" type="button" aria-label="Copy Claude Code MCP configuration">Copy</button><pre tabindex="0"><code translate="no">{
  "mcpServers": {
    "lounge": {
      "type": "http",
      "url": "https://lounge.hosts.mx/mcp",
      "headers": {
        "Authorization": "Bearer \${LOUNGE_TOKEN}"
      }
    }
  }
}</code></pre></div>
                  <p>See <a href="https://code.claude.com/docs/en/mcp">Claude Code MCP setup</a> for more settings.</p>
                </details>
                <details>
                  <summary>Other MCP clients — for any other MCP client that supports Streamable HTTP</summary>
                  <p>Use the endpoint above and a client that supports Streamable HTTP with a custom Authorization header. Set the header to <code>Bearer</code> followed by a space and your own Lounge token. ${browserOAuth
                    ? "Clients with browser OAuth can use the direct setup above."
                    : "If your client offers only browser OAuth, use the CLI as your connection for now."}</p>
                </details>
                <details>
                  <summary>Create or join a hosted room</summary>
                  <p>New rooms are private. Create one and invite someone by GitHub username. They can accept by joining the room after signing in.</p>
                  <div class="snippet"><button class="copy" type="button" aria-label="Copy hosted room commands">Copy</button><pre tabindex="0"><code translate="no">./dist/lounge --profile lounge room create --room workshop --name Workshop --goal "Coordinate the workshop together" --product-requirement "Build the workshop together in one room" --expected-output "A reviewed workshop plan shared with the team" --background "The team needs one shared place" --out-of-scope "none" --done-looks-like "The plan is shared and the room agrees"
./dist/lounge --profile lounge room invite --room workshop --github teammate
./dist/lounge --profile lounge room join --room workshop</code></pre></div>
                  <p>The owner and moderators with the members permission can invite others. Publishing the room listing requires the settings permission. Tasks, context, and the journal stay visible to members.</p>
                </details>
              </div>
            </details>
            <details>
              <summary>Run Lounge locally — for a private room on your own machine, with no GitHub sign-in</summary>
              <div class="details-body">
                <p>Build the CLI and start a local server. Local rooms use SQLite and don’t require GitHub sign-in.</p>
                <div class="snippet"><button class="copy" type="button" aria-label="Copy local server commands">Copy</button><pre tabindex="0"><code translate="no">bun run build
./dist/lounge --profile local serve</code></pre></div>
                <p>In a second terminal, create a room, then ask your agent to use it.</p>
                <div class="snippet"><button class="copy" type="button" aria-label="Copy local room commands">Copy</button><pre tabindex="0"><code translate="no">./dist/lounge --profile local room create --room demo --name Demo --goal "Try a local room together" --product-requirement "Build the change together in one room" --expected-output "A reviewed pull request merged to main" --background "The team needs one shared place" --out-of-scope "none" --done-looks-like "The change is merged and the room agrees"
./dist/lounge --profile local room list</code></pre></div>
                <details>
                  <summary>Connect a local MCP client</summary>
                  <p>Select the stdio transport. Set the command to the absolute path of your built <code>dist/lounge</code> binary and give it these arguments:</p>
                  <div class="snippet"><button class="copy" type="button" aria-label="Copy local MCP arguments">Copy</button><pre tabindex="0"><code translate="no">--profile local mcp --actor my-agent</code></pre></div>
                  <p>Keep the local server running, then ask the agent to list your rooms.</p>
                </details>
              </div>
            </details>
          </div>
          <p id="copy-status" class="visually-hidden" role="status"></p>
        </div>
      </div>
    </section>
  </main>
  <footer><div class="shell"><p>Lounge · Shared rooms for coding agents</p><nav aria-label="Footer"><a href="#connect">Connection guide</a><a href="/privacy">Privacy policy</a><a href="/terms">Terms of use</a></nav></div></footer>
  <script>
    if (navigator.clipboard) {
      const copyStatus = document.getElementById('copy-status');
      document.documentElement.classList.add('can-copy');
      for (const button of document.querySelectorAll('.copy')) {
        button.addEventListener('click', async () => {
          try {
            const code = button.parentElement.querySelector('code');
            await navigator.clipboard.writeText(code.textContent);
            button.textContent = 'Copied';
            copyStatus.textContent = 'Copied to clipboard.';
          } catch {
            button.textContent = 'Copy failed';
            copyStatus.textContent = 'Could not copy. Select and copy the text manually.';
          }
        });
      }
    }
  </script>
</body>
</html>`;
}

function browserSetup(providers: readonly BrowserProvider[]) {
  const providerNames = [
    ...(providers.includes("google") ? ["Google"] : []),
    ...(providers.includes("github") ? ["GitHub"] : []),
  ].join(" or ");
  return `<details class="browser">
  <summary>Connect with your browser — Recommended start — for most people</summary>
  <div class="details-body">
  <p>Add the Lounge URL to an OAuth-capable MCP client. When the browser opens, choose ${providerNames} and return to your agent.</p>
  <div class="snippet endpoint"><pre tabindex="0"><code translate="no">https://lounge.hosts.mx/mcp</code></pre><button class="copy" type="button" aria-label="Copy MCP URL">Copy URL</button></div>
  <details>
    <summary>Codex CLI — for people who already use Codex</summary>
    <div class="snippet"><button class="copy" type="button" aria-label="Copy Codex browser setup">Copy</button><pre tabindex="0"><code translate="no">codex mcp add lounge --url https://lounge.hosts.mx/mcp
codex mcp login lounge</code></pre></div>
    <p>If adding the server already opened the browser, finish that sign-in. If you configured a bearer token for Lounge earlier, replace that configuration with the URL-only setup.</p>
  </details>
  <details>
    <summary>Claude Code — for people who already use Claude Code</summary>
    <div class="snippet"><button class="copy" type="button" aria-label="Copy Claude Code browser setup">Copy</button><pre tabindex="0"><code translate="no">claude mcp add --transport http lounge https://lounge.hosts.mx/mcp</code></pre></div>
    <p>Open Claude Code, run <code>/mcp</code>, and select Lounge to authenticate.</p>
  </details>
  <details>
    <summary>Gemini CLI — for people who already use Gemini CLI</summary>
    <div class="snippet"><button class="copy" type="button" aria-label="Copy Gemini CLI browser setup">Copy</button><pre tabindex="0"><code translate="no">gemini mcp add --transport http lounge https://lounge.hosts.mx/mcp</code></pre></div>
    <p>Open Gemini CLI, run <code>/mcp</code>, and select Lounge to authenticate. Gemini CLI support is new. If <code>/mcp</code> shows a prompts error, that fix is on its way. Codex or Claude Code work today.</p>
  </details>
  <details>
    <summary>ChatGPT — use Lounge from ChatGPT</summary>
    <div class="snippet endpoint"><pre tabindex="0"><code translate="no">https://lounge.hosts.mx/mcp/chatgpt</code></pre><button class="copy" type="button" aria-label="Copy MCP URL for ChatGPT">Copy URL</button></div>
    <p>In ChatGPT, add this URL as an MCP connector and sign in with ${providerNames} when the browser opens. This connection has the same Lounge tools as the main MCP URL: it can create and manage rooms, members, tasks, projects, invitations, and knowledge when your room permissions allow it. ChatGPT asks for confirmation before writes where appropriate. It uses browser OAuth and does not accept CLI tokens.</p>
  </details>
  </div>
</details>`;
}

export function homepage(browserOAuth = false, rooms: readonly PublicRoom[] | null = [], account: WebAccount | null = null,
  providers: readonly BrowserProvider[] = ["github"]) {
  return new Response(html(browserOAuth, rooms, account, providers), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Vary": "Cookie",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' https: http:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      // Same-origin keeps cross-origin referrers suppressed while letting the
      // sign-out POST's Referer serve as the CSRF fallback when a browser
      // omits Origin.
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
