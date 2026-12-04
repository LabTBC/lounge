// Expose only the Lounge endpoints of Wrangler's local dev server.
const target = process.env.LOUNGE_WRANGLER_ORIGIN ?? "http://127.0.0.1:8787";
const origin = new URL(target);
if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1") {
  throw new Error("LOUNGE_WRANGLER_ORIGIN must refer to a loopback Wrangler server");
}
const paths = new Set([
  "/v1/operations", "/mcp", "/v1/auth/github/start", "/v1/auth/github/poll", "/v1/auth/whoami", "/v1/auth/revoke",
]);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.LOUNGE_PROXY_PORT ?? 8788),
  maxRequestBodySize: 128 * 1024,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (!paths.has(path)) return new Response(null, { status: 404 });
    const headers = new Headers();
    for (const name of ["authorization", "content-type", "accept", "origin", "mcp-protocol-version"]) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    try {
      headers.set("accept-encoding", "identity");
      const response = await fetch(new URL(path, origin), {
        method: request.method,
        headers,
        body: request.body,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      const responseHeaders = new Headers(response.headers);
      for (const name of ["content-encoding", "content-length", "transfer-encoding", "connection"]) {
        responseHeaders.delete(name);
      }
      const body = await response.arrayBuffer();
      return new Response(body.byteLength ? body : null, { status: response.status, headers: responseHeaders });
    } catch {
      return new Response("Lounge is temporarily unavailable", { status: 502 });
    }
  },
});
console.error(`Lounge tunnel proxy listening on 127.0.0.1:${server.port}`);
