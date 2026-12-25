import { emailFingerprint, fingerprintKey, normalizeVerifiedEmail, type AccountLinkEnv, type VerifiedEmail } from "./accounts";
import type { D1 } from "./store";

// The address is retained only in the browser, encrypted with a key derived
// from the server's email HMAC secret and the random session credential.
// Authenticating the account ID prevents a different session or a reassigned
// account from reading it.
const encoder = new TextEncoder();
const cookieKey = async (secret: string, session: string) => {
  const derivationKey = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const derived = await crypto.subtle.sign("HMAC", derivationKey, encoder.encode(`lounge-account-email-cookie-v1\n${session}`));
  return crypto.subtle.importKey("raw", derived, "AES-GCM", false, ["encrypt", "decrypt"]);
};

export async function sealAccountEmail(env: AccountLinkEnv, email: VerifiedEmail | null, session: string, accountId: string): Promise<string> {
  const normalized = email && normalizeVerifiedEmail(email.value);
  const secret = fingerprintKey(env);
  if (!normalized || !secret) return "";
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(accountId) }, await cookieKey(secret, session), encoder.encode(normalized)));
  return btoa(String.fromCharCode(...iv, ...encrypted)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function readAccountEmail(db: D1, env: AccountLinkEnv, value: string | null, session: string | null,
  accountId: string): Promise<string | null> {
  const secret = fingerprintKey(env);
  if (!secret || !session || !value || !/^[A-Za-z0-9_-]{39,2048}$/.test(value)) return null;
  let email: string | null;
  try {
    const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: encoder.encode(accountId) },
      await cookieKey(secret, session), bytes.slice(12));
    email = normalizeVerifiedEmail(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
  if (!email) return null;
  // Confirm the matching proof still belongs to this account. An old browser
  // session must not report a provider email that has since been replaced.
  const fingerprint = await emailFingerprint(env, { kind: "verified-email", value: email });
  if (!fingerprint) return null;
  const proof = await db.prepare("SELECT 1 FROM account_email_keys WHERE account_id = ? AND email_key = ?")
    .bind(accountId, fingerprint).first();
  return proof ? email : null;
}
