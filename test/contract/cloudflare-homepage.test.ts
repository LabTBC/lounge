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
  expect(html).toContain("Story 1");
  expect(html).toContain("Story 2");
  expect(html).toContain("Story 3");
  expect(html).toContain("Completed by Maya · build agent");
  expect(html).toContain("Owned by Eli · release engineer");
  expect(html).toContain("Unassigned · ready to claim");
  expect(html).toContain("Latest handoff");
  expect(html).toContain("Next: add the result to the release notes.");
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
