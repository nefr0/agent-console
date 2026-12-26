import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const issuer = "https://auth.openai.com";
export const resource = "https://api.openai.com/v1";
export const permission = "chatgpt.tokens.use.direct";
export const directory = path.join(
  process.env.AGENT_CONSOLE_DATA || path.join(os.homedir(), ".config", "agent-console"),
  "chatgpt-plan",
);

export function readPlan(name: string) {
  const file = path.join(directory, name);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function storePlan(name: string, value: unknown) {
  const temp = path.join(directory, randomUUID());
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, path.join(directory, name));
}

export async function tokenRequest(params: Record<string, string>) {
  const result = await fetch(issuer + "/api/accounts/oauth/token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({ ...params, resource }),
  });
  if (!result.ok) throw new Error("ChatGPT authorization failed. Run agent-console-plan login.");
  const data = await result.json();
  if (
    !data.access_token ||
    !Number.isFinite(data.expires_in) ||
    (data.scope && !data.scope.split(" ").includes(permission))
  )
    throw new Error("ChatGPT plan access unavailable.");
  return { ...data, expires: Date.now() + data.expires_in * 1000 };
}

// The CLI serializes access with flock because refresh tokens rotate.
export async function accessToken() {
  const saved = readPlan("session");
  if (!saved) throw new Error("Sign in with agent-console-plan login.");
  if (saved.expires > Date.now() + 300000) return saved.access_token;
  const fresh = await tokenRequest({
    grant_type: "refresh_token",
    client_id: saved.client_id,
    refresh_token: saved.refresh_token,
  });
  storePlan("session", { ...saved, ...fresh });
  return fresh.access_token;
}

export async function updateModels(access: string) {
  const result = await fetch(resource + "/models", {
    headers: { Authorization: "Bearer " + access },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!result.ok) throw new Error("ChatGPT model discovery failed.");
  const { models } = await result.json();
  const visible = models.filter(
    (entry: any) => entry.visibility === "list" && /^[a-z0-9._-]+$/i.test(entry.slug),
  );
  if (!visible.length) throw new Error("No visible ChatGPT models.");
  storePlan(
    "models",
    visible.map((entry: any) => ({
      slug: entry.slug,
      display_name: entry.display_name,
      supported_reasoning_levels: entry.supported_reasoning_levels,
      default_reasoning_level: entry.default_reasoning_level,
    })),
  );
  return visible.length;
}
