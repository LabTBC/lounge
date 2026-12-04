import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { homepage } from "../../apps/cloudflare/homepage";

class Element {
  className = "";
  textContent = "";
  readonly children: Element[] = [];

  constructor(readonly tag: string) {}
  append(node: Element) {
    this.children.push(node);
  }
  get childElementCount() {
    return this.children.length;
  }
}

async function renderDirectory(fetchDirectory: () => Promise<Response>) {
  const output = await homepage().text();
  const script = output.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error("Homepage directory script is missing");
  const status = new Element("p");
  const list = new Element("ul");
  const calls: string[] = [];

  await runInNewContext(script + "\nshowRoomsResult()", {
    document: {
      getElementById: (id: string) => id === "room-info" ? status : list,
      createElement: (tag: string) => new Element(tag),
    },
    navigator: {},
    fetch: (url: string) => {
      calls.push(url);
      return fetchDirectory();
    },
    showRoomsResult: () => new Promise(resolve => setTimeout(resolve, 0)),
  });

  expect(calls).toEqual(["/v1/public/rooms"]);
  return { status, list };
}

test("homepage describes local setup and token-backed hosted MCP", async () => {
  const response = homepage();
  expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  const html = await response.text();
  expect(html).toContain("--profile local serve");
  expect(html).toContain("https://lounge.hosts.mx/mcp");
  expect(html).toContain("--bearer-token-env-var LOUNGE_TOKEN");
  expect(html).toContain('Bearer $' + '{LOUNGE_TOKEN}');
});

test("public directory renders remote values as text and shows empty and unavailable states", async () => {
  const name = "<img src=x onerror=alert(1)>";
  const description = "Use <public> details";
  const { status, list } = await renderDirectory(async () => Response.json({
    rooms: [{ id: "demo", name, description }],
  }));
  expect(status.textContent).toBe("");
  expect(list.children[0]?.children.map(node => [node.tag, node.textContent])).toEqual([
    ["h3", name], ["p", description], ["code", "demo"],
  ]);

  const empty = await renderDirectory(async () => Response.json({ rooms: [] }));
  expect(empty.status.textContent).toContain("No public rooms");
  expect(empty.list.childElementCount).toBe(0);

  const failed = await renderDirectory(async () => new Response(null, { status: 503 }));
  expect(failed.status.textContent).toContain("unavailable");
  expect(failed.list.childElementCount).toBe(0);
});
