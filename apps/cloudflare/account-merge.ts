import type { D1 } from "./store";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const requestHash = async (token: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
  byte => byte.toString(16).padStart(2, "0")).join("");

export type MergePreview = {
  sourceUsername: string | null; targetUsername: string | null;
  rooms: number; claims: number; invitations: number; participants: number; conflicts: number;
};

// Bind proof of the existing account to the exact newly issued browser
// session. The source's fresh OAuth proof is recorded in the request.
export async function bindMergeProof(db: D1, returnPath: string, accountId: string, sessionHash: string,
  fingerprint: string | null, provider: string) {
  const token = /^\/auth\/link\/([A-Za-z0-9_-]{43})(?:\?|$)/.exec(returnPath)?.[1];
  if (!token || !fingerprint) return;
  await db.prepare(`UPDATE account_link_requests SET merge_session_hash = ? WHERE id = ? AND account_id = ?
    AND merge_source_id IS NOT NULL AND consumed_at IS NULL AND expires_at > unixepoch() AND email_key = ? AND provider <> ?
    AND EXISTS (SELECT 1 FROM account_identities WHERE account_id = ? AND provider = ? AND email_key = ?)`)
    .bind(sessionHash, await requestHash(token), accountId, fingerprint, provider, accountId, provider, fingerprint).all();
}

export async function readMergePreview(db: D1, token: string, sessionHash: string | null) {
  if (!tokenPattern.test(token) || !sessionHash) return null;
  const row = await db.prepare(`SELECT p.preview FROM account_merge_previews p JOIN account_link_requests r ON r.id = p.request_id
    JOIN web_sessions s ON s.token_hash = r.merge_session_hash AND s.github_id = r.account_id AND s.expires_at > unixepoch()
    WHERE p.request_id = ? AND r.merge_session_hash = ? AND r.consumed_at IS NULL AND r.expires_at > unixepoch()`)
    .bind(await requestHash(token), sessionHash).first();
  if (typeof row?.preview !== "string") return null;
  return { revision: row.preview, ...JSON.parse(row.preview) as MergePreview };
}

export async function confirmSameEmailMerge(db: D1, token: string, sessionHash: string | null, revision: string) {
  if (!tokenPattern.test(token) || !sessionHash || revision.length > 2048) return "unavailable";
  const id = await requestHash(token);
  try {
    const previous = await db.prepare(`SELECT a.target_id FROM account_merges a JOIN account_link_requests r ON r.id = a.request_id
      JOIN web_sessions s ON s.token_hash = r.merge_session_hash AND s.github_id = a.target_id AND s.expires_at > unixepoch()
      WHERE a.request_id = ? AND r.merge_session_hash = ?`).bind(id, sessionHash).first();
    if (previous) return "merged";
    const applied = await db.prepare(`INSERT INTO account_merges (source_id, target_id, request_id, preview)
      SELECT p.source_id, p.target_id, p.request_id, p.preview FROM account_merge_previews p JOIN account_link_requests r ON r.id = p.request_id
      WHERE p.request_id = ? AND r.merge_session_hash = ? AND p.preview = ? AND r.consumed_at IS NULL AND r.expires_at > unixepoch()
      AND json_extract(p.preview, '$.conflicts') = 0 RETURNING target_id`).bind(id, sessionHash, revision).first();
    return applied ? "merged" : "changed";
  } catch {
    // The transaction was refused or rolled back; never advertise success.
    return "changed";
  }
}

const prefix = (id: string) => id.startsWith("google:") || id.startsWith("github:") ? id : `github:${id}`;
const participant = (id: string, label: string) => `${prefix(id)}:${label}`;
function migratedActor(source: string, target: string, actor: string) {
  if (!actor.startsWith(`${prefix(source)}:`)) return null;
  return actor === participant(source, "web") ? participant(target, "web") : `${prefix(target)}:merged:${actor}`;
}

export async function canonicalMergedAccount(db: D1, accountId: string): Promise<string> {
  const alias = await db.prepare("SELECT target_id FROM account_merges WHERE source_id = ?").bind(accountId).first();
  return typeof alias?.target_id === "string" ? alias.target_id : accountId;
}

export async function resolveMergedCredential<T extends { accountId: string; actor: string }>(db: D1, identity: T) {
  const canonical = await canonicalMergedAccount(db, identity.accountId);
  if (canonical === identity.accountId) return identity;
  const actor = migratedActor(identity.accountId, canonical, identity.actor);
  return actor ? { ...identity, accountId: canonical, actor, originalActor: identity.actor } : null;
}

export async function actorForProviderSignIn(db: D1, accountId: string, providerAccountId: string, label: string) {
  if (providerAccountId !== accountId && await canonicalMergedAccount(db, providerAccountId) === accountId) {
    return migratedActor(providerAccountId, accountId, participant(providerAccountId, label)) ?? participant(accountId, label);
  }
  return participant(accountId, label);
}
