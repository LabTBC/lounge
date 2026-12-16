import { expect, test } from "bun:test";
import { homepage } from "../../apps/cloudflare/homepage";

test("homepage describes local setup and token-backed hosted MCP", async () => {
  const response = homepage();
  expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  const html = await response.text();
  expect(html).toContain("--profile local serve");
  expect(html).toContain("https://lounge.hosts.mx/mcp");
  expect(html).toContain("--bearer-token-env-var LOUNGE_TOKEN");
  expect(html).toContain('Bearer $' + '{LOUNGE_TOKEN}');
});

test("homepage release example makes ownership and the next handoff visible", async () => {
  const html = await homepage().text();
  expect(html).toContain('aria-label="Release prep tasks"');
  expect(html).toContain("3 collaborators");
  expect(html).toContain("Check the macOS build");
  expect(html).toContain("Completed by Maya · build agent");
  expect(html).toContain("Owned by Eli · release engineer");
  expect(html).toContain("Unassigned · ready to claim");
  expect(html).toContain("Latest handoff");
  expect(html).toContain("Next: add the result to the release notes.");
});

test("homepage start here gives a numbered path for a creator and an invitee", async () => {
  const html = await homepage().text();
  expect(html).toContain('id="start-here"');
  expect(html).toContain("Start here");
  expect(html.indexOf('id="start-here"')).toBeLessThan(html.indexOf('id="rooms"'));
  expect(html).toContain("Create a room");
  expect(html).toContain("Join a room you were invited to");
  expect(html).toContain('href="/auth/web/github">Sign in with GitHub</a>');
  expect(html).toContain('href="/rooms/new/">Create a room</a>');
  expect(html).toContain("Invite a colleague by GitHub username");
  expect(html).toContain("one-time invitation link");
  expect(html).toContain('href="/rooms#pending-invitations">Invitations</a>');
  expect(html).toContain("Accept invitation");
  const creator = html.indexOf("Create a room</h3>");
  const invitee = html.indexOf("Join a room you were invited to</h3>");
  expect(creator).toBeGreaterThan(-1);
  expect(invitee).toBeGreaterThan(creator);
  expect(html.indexOf("Sign in with GitHub", creator)).toBeLessThan(html.indexOf("Create a room</a>", creator));
  expect(html.indexOf("My rooms</a>", invitee)).toBeLessThan(html.indexOf("Accept invitation", invitee));
});

test("homepage start here tells a signed-in creator they are already signed in", async () => {
  const html = await homepage(true, [], { accountId: "11637081", login: "wlmb2", provider: "github" }).text();
  expect(html).toContain("You are signed in as @wlmb2.");
  expect(html).toContain('href="/rooms">Open My rooms</a>');
});

test("homepage consolidates browser sign-in into one provider choice", async () => {
  const html = await homepage(true, [], null, ["github", "google"]).text();
  expect(html).toContain('class="primary" href="/auth/web/sign-in">Sign in</a>');
  expect(html).toContain('href="/auth/web/sign-in">Sign in</a>');
  expect(html).not.toContain('href="/auth/web/github"');
  expect(html).not.toContain('href="/auth/web/google"');
  expect(html).toContain("choose Google or GitHub");
});

test("homepage includes escaped public rooms in its initial HTML", async () => {
  const response = homepage(true, [{
    id: "demo",
    name: "<img src=x onerror=alert(1)>",
    description: "Use <public> & curated details",
  }]);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Content-Security-Policy")).toContain("img-src 'self' https: http:");
  const html = await response.text();
  expect(html).toContain("Anyone can see this public directory.");
  expect(html).toContain("Tasks and journals are visible to room members.");
  expect(html).toContain("After signing in, ask your agent to list your rooms or help you create one around a shared goal.");
  expect(html).toContain("<h3>&lt;img src=x onerror=alert(1)&gt;</h3>");
  expect(html).toContain('<div class="room-description markdown-body"><p>Use &#60;public&#62; &#38; curated details</p></div>');
  expect(html).toContain('translate="no">demo</code>');
  expect(html).not.toContain("<img src=x");

  expect(html.indexOf('id="rooms"')).toBeLessThan(html.indexOf('id="connect"'));
  expect(await homepage().text()).toContain("No public rooms are listed right now.");
  expect(await homepage(false, null).text()).toContain("The room directory is unavailable.");
});
