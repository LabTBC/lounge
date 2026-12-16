import type { D1 } from "./store";

// Canonical hosted-account resolution, verified-email linking, and the
// single-use link confirmation flow. The plaintext email returned by a
// provider is used only inside this module to compute a versioned HMAC
// fingerprint; it is never persisted, returned, journaled, or logged.

export type Provider = "github" | "google";
// Branded transient email: crossing a serialization or storage boundary with
// this value is a defect, so call sites can spot it by type.
export type VerifiedEmail = { readonly kind: "verified-email"; readonly value: string };

export type ProviderIdentityInput = {
  provider: Provider;
  subject: string;
  login: string;
  email: VerifiedEmail | null;
};

export type Resolution =
  | { status: "known"; accountId: string; login: string }
  | { status: "provisioned"; accountId: string; login: string }
  | { status: "email_unverified"; reason: "missing" }
  | { status: "link_required"; accountId: string; login: string; linkToken: string }
  | { status: "email_conflict"; accountId: string; login: string };

export type LinkOutcome =
  | { status: "linked"; accountId: string }
  | { status: "already_linked" }
  | { status: "not_found" };

export interface AccountLinkEnv {
  ACCOUNT_LINK_EMAIL_HMAC_KEY?: string;
}

const now = () => Math.floor(Date.now() / 1000);
const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
// Local SHA-256 (same shape as auth.hash) kept here so accounts.ts and
// auth.ts do not import each other.
const tokenHash = async (data: string) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data))));
// 32 random bytes encode to 43 unpadded base64url characters, matching the
// invitation-link token shape so the same strict gate applies before hashing.
const linkTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const linkRequestLifetime = 600;
// HMAC keys below this length are treated as not configured so a placeholder
// or mistyped secret can never quietly enable weak matching.
const minimumHmacKeyLength = 16;

// Maps a stored account identifier to its stable provider identity. GitHub
// accounts are bare numeric IDs; Google accounts are `google:<encoded sub>`.
export function identityOf(accountId: string): { provider: Provider; subject: string } {
  return accountId.startsWith("google:")
    ? { provider: "google", subject: accountId.slice("google:".length) }
    : { provider: "github", subject: accountId };
}

export function canonicalAccountId(provider: Provider, subject: string): string {
  return provider === "google" ? `google:${subject}` : subject;
}

// Normalizes a provider-verified email for matching only. Deliberately no
// Gmail dot/plus alias rewriting: two spellings are different people unless
// the provider itself says they are the same verified address.
export function normalizeVerifiedEmail(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  return /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/.test(normalized) && normalized.length <= 320 ? normalized : null;
}

function fingerprintKey(env: AccountLinkEnv) {
  const key = env.ACCOUNT_LINK_EMAIL_HMAC_KEY;
  return typeof key === "string" && key.length >= minimumHmacKeyLength ? key : null;
}

// Versioned so a future key rotation can coexist with existing fingerprints.
// Exported for contract tests; production callers go through
// resolveHostedIdentity, which is the only place emails are accepted.
export async function emailFingerprint(env: AccountLinkEnv, email: VerifiedEmail | null): Promise<string | null> {
  const key = fingerprintKey(env);
  const normalized = email ? normalizeVerifiedEmail(email.value) : null;
  if (!key || !normalized) return null;
  const mac = await crypto.subtle.sign("HMAC",
    await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    new TextEncoder().encode(`lounge-email-v1\n${normalized}`));
  return `v1:${hex(new Uint8Array(mac))}`;
}

function randomLinkToken() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// Extracts the resolver input from a browser identity result without keeping
// the email anywhere beyond this call.
export function providerIdentity(identity: { accountId: string; login: string; email: VerifiedEmail | null }): ProviderIdentityInput {
  const { provider: resolvedProvider, subject } = identityOf(identity.accountId);
  return { provider: resolvedProvider, subject, login: identity.login, email: identity.email };
}

// An email key is refreshed when the provider reports a new verified email.
// The stable provider identity stays linked even when its email changes.
async function recordIdentityEmailKey(db: D1, accountId: string, provider: Provider, subject: string, fingerprint: string) {
  const identity = await db.prepare("SELECT email_key FROM account_identities WHERE provider = ? AND subject = ?")
    .bind(provider, subject).first() as { email_key: string | null } | null;
  const previous = identity?.email_key ?? null;
  if (previous === fingerprint) return;
  await db.batch([
    db.prepare("UPDATE account_identities SET email_key = ? WHERE provider = ? AND subject = ?")
      .bind(fingerprint, provider, subject),
    db.prepare(`INSERT INTO account_email_keys (account_id, email_key, added_at) VALUES (?, ?, ?)
      ON CONFLICT(account_id, email_key) DO NOTHING`).bind(accountId, fingerprint, now()),
    // Drop the previous key only when no other linked identity still proves it.
    db.prepare(`DELETE FROM account_email_keys WHERE account_id = ? AND email_key = ?
      AND NOT EXISTS (SELECT 1 FROM account_identities i
        WHERE i.account_id = account_email_keys.account_id AND i.email_key = account_email_keys.email_key)`)
      .bind(accountId, previous),
  ]);
}

// Central resolution used by web sign-in, MCP browser OAuth, and GitHub
// Device Flow:
// - a known identity resolves to its canonical account;
// - an unknown identity without a verified email is refused (a declined
//   scope must never strand a linkless account);
// - an unknown identity whose email fingerprint matches exactly one account
//   enters the single-use linking confirmation flow;
// - an unknown identity whose fingerprint matches two accounts stops: two
//   existing canonical accounts are never merged silently;
// - otherwise a new canonical account is provisioned atomically.
export async function resolveHostedIdentity(db: D1, env: AccountLinkEnv, identity: ProviderIdentityInput): Promise<Resolution> {
  const current = now();
  const known = await db.prepare("SELECT account_id FROM account_identities WHERE provider = ? AND subject = ?")
    .bind(identity.provider, identity.subject).first() as { account_id: string } | null;
  const fingerprint = await emailFingerprint(env, identity.email);
  if (known) {
    await db.batch([
      db.prepare("UPDATE accounts SET login = ? WHERE id = ?").bind(identity.login, known.account_id),
      db.prepare("UPDATE room_access SET github_login = ? WHERE github_id = ? AND github_login IS NOT ?")
        .bind(identity.login, known.account_id, identity.login),
    ]);
    if (fingerprint) await recordIdentityEmailKey(db, known.account_id, identity.provider, identity.subject, fingerprint);
    return { status: "known", accountId: known.account_id, login: identity.login };
  }
  if (!identity.email) return { status: "email_unverified", reason: "missing" };
  if (fingerprint) {
    const matches = (await db.prepare(`SELECT k.account_id, a.login FROM account_email_keys k
      JOIN accounts a ON a.id = k.account_id WHERE k.email_key = ? ORDER BY k.added_at, k.account_id LIMIT 2`)
      .bind(fingerprint).all()).results as { account_id: string; login: string | null }[];
    if (matches.length === 1) {
      const token = randomLinkToken();
      await db.batch([
        db.prepare("DELETE FROM account_link_requests WHERE expires_at <= ?").bind(current),
        db.prepare(`INSERT INTO account_link_requests (id, account_id, provider, subject, login, email_key, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
          .bind(await tokenHash(token), matches[0].account_id, identity.provider, identity.subject, identity.login, fingerprint, current, current + linkRequestLifetime),
      ]);
      return { status: "link_required", accountId: matches[0].account_id, login: matches[0].login ?? identity.login, linkToken: token };
    }
    if (matches.length > 1) {
      return { status: "email_conflict", accountId: matches[0].account_id, login: matches[0].login ?? identity.login };
    }
  }
  const canonical = canonicalAccountId(identity.provider, identity.subject);
  // One transaction on D1: a concurrent resolution for the same identity
  // either wins the (provider, subject) insert or finds the winner's row.
  const batch = [
    db.prepare(`INSERT INTO accounts (id, login, created_at) VALUES (?, ?, ?)
      ON CONFLICT(id) DO NOTHING`).bind(canonical, identity.login, current),
    db.prepare(`INSERT INTO account_identities (provider, subject, account_id, email_key, linked_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider, subject) DO NOTHING`)
      .bind(identity.provider, identity.subject, canonical, fingerprint, current),
    ...(fingerprint ? [db.prepare(`INSERT INTO account_email_keys (account_id, email_key, added_at) VALUES (?, ?, ?)
      ON CONFLICT(account_id, email_key) DO NOTHING`).bind(canonical, fingerprint, current)] : []),
    db.prepare("SELECT account_id FROM account_identities WHERE provider = ? AND subject = ?")
      .bind(identity.provider, identity.subject),
  ];
  const results = await db.batch(batch);
  const accountId = (results.at(-1)!.results[0] as { account_id: string }).account_id;
  if (accountId !== canonical) {
    await db.batch([
      db.prepare("UPDATE accounts SET login = ? WHERE id = ?").bind(identity.login, accountId),
      db.prepare("UPDATE room_access SET github_login = ? WHERE github_id = ? AND github_login IS NOT ?")
        .bind(identity.login, accountId, identity.login),
    ]);
    if (fingerprint) await recordIdentityEmailKey(db, accountId, identity.provider, identity.subject, fingerprint);
    return { status: "known", accountId, login: identity.login };
  }
  return { status: "provisioned", accountId, login: identity.login };
}

// Single-use confirmation: consumes the pending request and attaches the
// identity to the canonical account. Attaching additionally requires an
// active session for that account, enforced by the web route that calls this.
export async function attachPendingIdentity(db: D1, token: string): Promise<LinkOutcome> {
  if (!linkTokenPattern.test(token)) return { status: "not_found" };
  const consumed = await db.prepare(`UPDATE account_link_requests SET consumed_at = unixepoch()
    WHERE id = ? AND consumed_at IS NULL AND expires_at > unixepoch()
    RETURNING account_id, provider, subject, email_key`).bind(await tokenHash(token)).first() as
    { account_id: string; provider: Provider; subject: string; email_key: string } | null;
  if (!consumed) return { status: "not_found" };
  const existing = await db.prepare("SELECT account_id FROM account_identities WHERE provider = ? AND subject = ?")
    .bind(consumed.provider, consumed.subject).first() as { account_id: string } | null;
  if (existing) {
    if (existing.account_id !== consumed.account_id) return { status: "already_linked" };
    return { status: "linked", accountId: existing.account_id };
  }
  await db.batch([
    db.prepare(`INSERT INTO account_identities (provider, subject, account_id, email_key, linked_at)
      VALUES (?, ?, ?, ?, unixepoch()) ON CONFLICT(provider, subject) DO NOTHING`)
      .bind(consumed.provider, consumed.subject, consumed.account_id, consumed.email_key),
    db.prepare(`INSERT INTO account_email_keys (account_id, email_key, added_at) VALUES (?, ?, unixepoch())
      ON CONFLICT(account_id, email_key) DO NOTHING`).bind(consumed.account_id, consumed.email_key),
  ]);
  return { status: "linked", accountId: consumed.account_id };
}

export type PendingLinkRequest = {
  accountId: string; provider: Provider; login: string | null; expired: boolean; consumed: boolean;
};

export async function findPendingLinkRequest(db: D1, token: string): Promise<PendingLinkRequest | null> {
  if (!linkTokenPattern.test(token)) return null;
  const row = await db.prepare(`SELECT account_id, provider, login, expires_at, consumed_at
    FROM account_link_requests WHERE id = ?`).bind(await tokenHash(token)).first() as
    { account_id: string; provider: Provider; login: string | null; expires_at: number; consumed_at: number | null } | null;
  if (!row) return null;
  return { accountId: row.account_id, provider: row.provider, login: row.login,
    expired: row.consumed_at !== null || row.expires_at <= now(), consumed: row.consumed_at !== null };
}

export type LinkedIdentity = { provider: Provider; label: string; linkedAt: string | null };

// Account page data: linked sign-in methods only. Never fingerprints, never
// emails.
export async function linkedIdentities(db: D1, accountId: string): Promise<LinkedIdentity[]> {
  const { results } = await db.prepare(
    `SELECT provider, account_id, linked_at FROM account_identities WHERE account_id = ? ORDER BY provider, subject`)
    .bind(accountId).all();
  return results.map(row => ({
    provider: row.provider as Provider,
    label: row.provider === "google" ? String(row.account_id) : "",
    linkedAt: typeof row.linked_at === "number" ? new Date(row.linked_at * 1000).toISOString().slice(0, 10) : null,
  }));
}

export function providerLabel(provider: Provider) {
  return provider === "google" ? "Google" : "GitHub";
}
