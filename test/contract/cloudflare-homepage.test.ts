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

test("homepage includes escaped public rooms in its initial HTML", async () => {
  const response = homepage(true, [{
    id: "demo",
    name: "<img src=x onerror=alert(1)>",
    description: "Use <public> & curated details",
  }]);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const html = await response.text();
  expect(html).toContain("Anyone can see this public directory.");
  expect(html).toContain("Tasks and journals are visible to room members.");
  expect(html).toContain("After signing in, ask your agent to list the rooms your account can access.");
  expect(html).toContain("<h3>&lt;img src=x onerror=alert(1)&gt;</h3>");
  expect(html).toContain("<p>Use &lt;public&gt; &amp; curated details</p>");
  expect(html).toContain('translate="no">demo</code>');
  expect(html).not.toContain("<img src=x");
  expect(html.indexOf('id="rooms"')).toBeLessThan(html.indexOf('id="connect"'));
  expect(await homepage().text()).toContain("No public rooms are listed right now.");
  expect(await homepage(false, null).text()).toContain("The room directory is unavailable.");
});
