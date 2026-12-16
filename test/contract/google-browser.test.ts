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

test("Google browser identity uses a name-derived login and keeps the email private", async () => {
  const identity = await googleIdentity(fetcher({ sub: "user/with?reserved*", email: "person@example.test", email_verified: true, name: "Maria Garcia" }),
    env, "https://lounge.example/auth/google/callback", "test-code", "test-verifier");
  // The verified email is transient: the stable fields carry the account id
  // and label, and serialization of those fields never includes the email.
  expect(identity.accountId).toBe("google:user%2Fwith%3Freserved%2A");
  expect(identity.login).toBe("maria-garcia");
  expect(JSON.stringify({ accountId: identity.accountId, login: identity.login })).not.toContain("person@example.test");
  expect(identity.email?.value).toBe("person@example.test");
});

test("Google browser identity falls back to a stable label without a name", async () => {
  const identity = await googleIdentity(fetcher({ sub: "We:ird*Subject", email: "person@example.test", email_verified: true }),
    env, "https://lounge.example/auth/google/callback", "test-code", "test-verifier");
  expect(identity.accountId).toBe("google:We%3Aird%2ASubject");
  expect(identity.login).toBe("google-user-weirdsubject");
});

test("Google browser identity rejects an unverified email profile", async () => {
  await expect(googleIdentity(fetcher({ sub: "subject", email: "person@example.test", email_verified: false }),
    env, "https://lounge.example/auth/google/callback", "test-code", "test-verifier"))
    .rejects.toMatchObject({ reason: "google_profile_invalid" });
});
