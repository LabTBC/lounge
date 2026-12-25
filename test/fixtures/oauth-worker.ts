import { createWorker } from "../../apps/cloudflare/worker";

export default createWorker(async (input, init) => {
  const url = String(input);
  const auth = new Headers(init?.headers).get("Authorization");
  if (auth === "Bearer merge-github-token") {
    if (url === "https://api.github.com/user") return Response.json({ id: 8500, login: "merge-github" });
    if (url === "https://api.github.com/user/emails") return Response.json([{ email: "merge@example.test", verified: true, primary: true }]);
  }
  if (auth === "Bearer merge-google-token" && url === "https://openidconnect.googleapis.com/v1/userinfo") {
    return Response.json({ sub: "merge-google", email: "merge@example.test", email_verified: true, name: "Merge Google" });
  }
  if (url === "https://github.com/login/oauth/access_token") {
    const values = init?.body as URLSearchParams;
    if (!["test-github-code", "merge-github-code"].includes(String(values.get("code"))) || !values.get("code_verifier") || values.get("client_secret") !== "test-secret") {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    return Response.json({ access_token: values.get("code") === "merge-github-code" ? "merge-github-token" : "test-github-access-token" });
  }
  if (url === "https://api.github.com/user" && new Headers(init?.headers).get("Authorization") === "Bearer test-github-access-token") {
    return Response.json({ id: 501, login: "oauth-test" });
  }
  if (url === "https://api.github.com/user/emails" && new Headers(init?.headers).get("Authorization") === "Bearer test-github-access-token") {
    return Response.json([{ email: "oauth-test@example.test", verified: true, primary: true }]);
  }
  if (url === "https://api.github.com/users/sent-fixture") return Response.json({ id: 512, login: "sent-fixture", type: "User" });
  if (url === "https://oauth2.googleapis.com/token") {
    const values = init?.body as URLSearchParams;
    if (!["test-google-code", "merge-google-code"].includes(String(values.get("code"))) || !values.get("code_verifier") ||
        values.get("client_secret") !== "test-google-secret" || values.get("grant_type") !== "authorization_code") {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    return Response.json({ access_token: values.get("code") === "merge-google-code" ? "merge-google-token" : "test-google-access-token" });
  }
  if (url === "https://openidconnect.googleapis.com/v1/userinfo" &&
      new Headers(init?.headers).get("Authorization") === "Bearer test-google-access-token") {
    return Response.json({ sub: "google-test-subject", email: "google-oauth@example.test", email_verified: true, name: "Google Test" });
  }
  return Response.json({ error: "unmocked" }, { status: 502 });
});
