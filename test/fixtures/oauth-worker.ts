import { createWorker } from "../../apps/cloudflare/worker";

export default createWorker(async (input, init) => {
  const url = String(input);
  if (url === "https://github.com/login/oauth/access_token") {
    const values = init?.body as URLSearchParams;
    if (values.get("code") !== "test-github-code" || !values.get("code_verifier") || values.get("client_secret") !== "test-secret") {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    return Response.json({ access_token: "test-github-access-token" });
  }
  if (url === "https://api.github.com/user" && new Headers(init?.headers).get("Authorization") === "Bearer test-github-access-token") {
    return Response.json({ id: 501, login: "oauth-test" });
  }
  return Response.json({ error: "unmocked" }, { status: 502 });
});
