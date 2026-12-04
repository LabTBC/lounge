import { existsSync, writeFileSync } from "node:fs";
import { LoungeError } from "../../../packages/protocol";
import { remoteOrigin } from "./profiles";
import { remoteToken } from "./transport";

type Device = { device_code: string; user_code: string; verification_uri: string; expires_in: number; interval: number };
type Poll = { pending: true; interval: number } | { token: string; actor: string; login: string; expires_at: number };

export async function remoteAuth(action: string | undefined, options: { label?: string; "token-file"?: string }) {
  const base = process.env.LOUNGE_URL;
  if (!base) throw new LoungeError("invalid_request", "Select a remote profile before signing in");
  const origin = remoteOrigin(base);
  async function post(path: string, payload = {}, token?: string) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(new URL(path, origin), {
      method: "POST", headers, body: JSON.stringify(payload), redirect: "error", signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();
    if (!data.ok) throw new LoungeError(data.code, data.message);
    return data.result;
  }

  if (action === "whoami" || action === "revoke") {
    if (options.label || options["token-file"]) throw new LoungeError("invalid_request", "Set LOUNGE_TOKEN_FILE to select a token");
    return post(`/v1/auth/${action}`, {}, remoteToken());
  }
  if (action !== "login") throw new LoungeError("invalid_request", "Use auth login, auth whoami, or auth revoke");
  const file = options["token-file"];
  if (!file || existsSync(file)) throw new LoungeError("invalid_request", "Supply a new --token-file path");
  const device: Device = await post("/v1/auth/github/start", { label: options.label ?? "cli" });
  if (device.verification_uri !== "https://github.com/login/device" || !/^[A-Z0-9-]+$/.test(device.user_code)) {
    throw new LoungeError("invalid_request", "The remote returned invalid GitHub verification details");
  }
  console.error(`Open ${device.verification_uri} and enter ${device.user_code} to sign in.`);

  const deadline = Date.now() + Math.min(device.expires_in, 900) * 1000;
  let interval = Math.max(device.interval, 5);
  while (Date.now() + interval * 1000 <= deadline) {
    await Bun.sleep(interval * 1000);
    const login: Poll = await post("/v1/auth/github/poll", { device_code: device.device_code });
    if ("pending" in login) {
      interval = Math.max(login.interval, 1);
      continue;
    }
    if (!/^lounge_[0-9a-f]{64}$/.test(login.token)) throw new LoungeError("invalid_request", "Remote returned an invalid Lounge token");
    try {
      writeFileSync(file, login.token + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      try { await post("/v1/auth/revoke", {}, login.token); } catch { /* The unused token also expires. */ }
      throw error;
    }
    return { actor: login.actor, login: login.login, expires_at: login.expires_at, token_file: file };
  }
  throw new LoungeError("expired_login", "Device sign-in expired. Run auth login again.");
}
