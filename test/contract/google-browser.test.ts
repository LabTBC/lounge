import { expect, test } from "bun:test";
import { googleIdentity } from "../../apps/cloudflare/google-browser";

const env = { GOOGLE_CLIENT_ID: "test-client", GOOGLE_CLIENT_SECRET: "test-secret" };

function fetcher(profile: object): typeof fetch {
  return (async (input, init) => {
    const url = String(input);
    if (url === "https://oauth2.googleapis.com/token") {
      const body = init?.body as URLSearchParams;
      expect(body.get("client_id")).toBe("test-client");
      expect(body.get("client_secret")).toBe("test-secret");
      expect(body.get("grant_type")).toBe("authorization_code");
      expect(body.get("code_verifier")).toBe("test-verifier");
      return Response.json({ access_token: "upstream-token" });
    }
    expect(url).toBe("https://openidconnect.googleapis.com/v1/userinfo");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer upstream-token");
    return Response.json(profile);
  }) as typeof fetch;
}

test("Google browser identity uses verified email and a provider-scoped subject", async () => {
  const identity = await googleIdentity(fetcher({ sub: "user/with?reserved*", email: "person@example.test", email_verified: true }),
    env, "https://lounge.example/auth/google/callback", "test-code", "test-verifier");
  expect(identity).toEqual({ accountId: "google:user%2Fwith%3Freserved%2A", login: "person@example.test" });
});

test("Google browser identity rejects an unverified email profile", async () => {
  await expect(googleIdentity(fetcher({ sub: "subject", email: "person@example.test", email_verified: false }),
    env, "https://lounge.example/auth/google/callback", "test-code", "test-verifier"))
    .rejects.toMatchObject({ reason: "google_profile_invalid" });
});
