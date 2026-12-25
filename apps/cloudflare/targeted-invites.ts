import { LoungeError } from "../../packages/protocol";
import { emailFingerprint, normalizeVerifiedEmail, type AccountLinkEnv } from "./accounts";
import type { D1 } from "./store";

export type InviteTarget = { emailKey: string | null; accountId: string | null; label: string };

// All target eligibility checks use the current canonical account proof,
// including the conditional consume inside the redemption transaction.
export const targetMatches = `(l.target_account_id = ? OR EXISTS (
  SELECT 1 FROM account_email_keys k WHERE k.account_id = ? AND k.email_key = l.target_email_key))`;
export const targetIsSet = "(l.target_account_id IS NOT NULL OR l.target_email_key IS NOT NULL)";
export const liveLink = "l.redeemed_at IS NULL AND l.revoked_at IS NULL AND l.expires_at > unixepoch()";

export async function pendingTargetedInvite(db: D1, room: string, accountId: string) {
  return db.prepare(`SELECT l.id, l.token_hash FROM room_invite_links l JOIN rooms r ON r.id = l.room AND r.status = 'active'
    WHERE l.room = ? AND ${liveLink}
    AND ${targetMatches} ORDER BY l.created_at, l.id LIMIT 1`).bind(room, accountId, accountId).first() as
    Promise<{ id: string; token_hash: string } | null>;
}

// Managers need to recognize the address they entered. Keep only ciphertext
// and its HMAC matching proof in D1. The separate key domain and room/proof
// associated data prevent reuse of ciphertext for another recipient or room.
const encoder = new TextEncoder();
async function labelKey(env: AccountLinkEnv) {
  const secret = env.ACCOUNT_LINK_EMAIL_HMAC_KEY;
  if (!secret || secret.length < 16) return null;
  const hmac = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const key = await crypto.subtle.sign("HMAC", hmac, encoder.encode("lounge-invite-email-label-v1"));
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function sealLabel(env: AccountLinkEnv, room: string, fingerprint: string, email: string) {
  const key = await labelKey(env);
  if (!key) throw new LoungeError("invalid_request", "Email invitations are not configured for this Lounge.");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv,
    additionalData: encoder.encode(`${room}\n${fingerprint}`) }, key, encoder.encode(email)));
  return btoa(String.fromCharCode(...iv, ...ciphertext));
}

export async function resolveInviteTarget(db: D1, env: AccountLinkEnv, room: string, kind: "email" | "username", input: string): Promise<InviteTarget> {
  if (kind === "email") {
    const email = normalizeVerifiedEmail(input);
    if (!email) throw new LoungeError("invalid_request", "Enter a valid email address.");
    const emailKey = await emailFingerprint(env, { kind: "verified-email", value: email });
    if (!emailKey) throw new LoungeError("invalid_request", "Email invitations are not configured for this Lounge.");
    return { emailKey, accountId: null, label: await sealLabel(env, room, emailKey, email) };
  }
  const username = input.trim().replace(/^@/, "").toLowerCase();
  if (!/^[a-z][a-z0-9]{2,29}$/.test(username)) throw new LoungeError("invalid_request", "Enter a valid Lounge username.");
  const account = await db.prepare("SELECT id FROM accounts WHERE username = ?").bind(username).first();
  if (!account) throw new LoungeError("not_found", "Lounge username was not found.");
  return { accountId: String(account.id), emailKey: null, label: username };
}

export async function targetedInviteLabels(db: D1, env: AccountLinkEnv, room: string, manager: string) {
  const { results } = await db.prepare(`SELECT l.id, l.target_email_key, l.target_account_id, l.target_label, recipient.username
    FROM room_invite_links l LEFT JOIN accounts recipient ON recipient.id = l.target_account_id WHERE l.room = ? AND ${targetIsSet}
    AND EXISTS (SELECT 1 FROM room_access a WHERE a.room = l.room AND a.github_id = ?
      AND (a.role = 'owner' OR (a.role = 'member' AND (',' || a.grants || ',') LIKE '%,members,%')))
    ORDER BY l.created_at DESC, l.id DESC`)
    .bind(room, manager).all();
  const key = await labelKey(env);
  const labels = await Promise.all(results.map(async row => {
    if (!row.target_email_key) return [String(row.id), row.username ? `Lounge username @${String(row.username)}` : "Lounge username invitation"] as const;
    let label = "Email invitation";
    if (key) {
      try {
        const bytes = Uint8Array.from(atob(String(row.target_label)), char => char.charCodeAt(0));
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12),
          additionalData: encoder.encode(`${room}\n${String(row.target_email_key)}`) }, key, bytes.slice(12));
        label = new TextDecoder().decode(plain);
      } catch { /* Older ciphertext may be inaccessible after key rotation. */ }
    }
    return [String(row.id), label] as const;
  }));
  return new Map(labels);
}
