import type { D1 } from "./store";

const reserved = new Set([
  "admin", "administrator", "lounge", "support", "help", "system", "root",
  "moderator", "mod", "owner", "staff", "team", "official", "security",
  "abuse", "postmaster", "webmaster", "api", "www", "mail", "billing",
  "info", "contact", "hello", "guest", "user", "users", "room", "rooms",
  "invite", "login", "signup", "settings", "account", "profile", "me",
  "everyone", "all", "null", "undefined", "anonymous", "deleted", "unknown",
]);

export async function accountUsername(db: D1, accountId: string): Promise<string | null> {
  const row = await db.prepare("SELECT username FROM accounts WHERE id = ?")
    .bind(accountId).first();
  return typeof row?.username === "string" ? row.username : null;
}

export async function claimUsername(db: D1, accountId: string, input: string) {
  if (input.length < 3 || input.length > 30 || !/^[A-Za-z]/.test(input) || /[^A-Za-z0-9]/.test(input)) {
    return { status: 400, message: "Use 3–30 letters or numbers, starting with a letter. Spaces and special characters are not allowed." };
  }
  const username = input.toLowerCase();
  if (reserved.has(username)) {
    return { status: 400, message: "This username is reserved. Choose another name." };
  }

  // One statement atomically claims the new name and frees the previous one.
  // The unique index also protects against competing writes outside this path.
  const changed = await db.prepare(`UPDATE accounts SET username = ? WHERE id = ?
    AND NOT EXISTS (SELECT 1 FROM accounts WHERE username = ? AND id <> ?)
    RETURNING username`).bind(username, accountId, username, accountId).first();
  if (changed) return { status: 200, username } as const;
  const account = await db.prepare("SELECT id FROM accounts WHERE id = ?").bind(accountId).first();
  return account
    ? { status: 409, message: "This username is already taken. Choose another name." }
    : { status: 409, message: "Your account could not be found. Sign in again and retry." };
}
