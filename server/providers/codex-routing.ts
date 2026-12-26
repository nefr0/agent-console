import { fileURLToPath } from "node:url";
import { headroom } from "../headroom.ts";
import { resource } from "./plan-account.ts";

// Match Headroom's Codex session wrapper: the CLI override also covers WebSockets.
// Keep the built-in provider, native login, model selection, and durable CODEX_HOME.
export function codexRouting(env: NodeJS.ProcessEnv, proxy = headroom.url()) {
  const routed = { ...env };
  const managed = `${headroom.state().url}/v1`;
  const inherited = routed.OPENAI_BASE_URL?.replace(/\/+$/, "");
  if (inherited === managed) delete routed.OPENAI_BASE_URL;
  // An explicitly selected external endpoint remains user controlled.
  if (!proxy || (inherited && inherited !== managed)) return { env: routed, args: [] as string[] };
  const base = `${proxy}/v1`;
  routed.OPENAI_BASE_URL = base;
  return { env: routed, args: ["-c", `openai_base_url=${JSON.stringify(base)}`] };
}

export const planPrefix = "plan/";
export function codexModel(model: string) {
  return model.startsWith(planPrefix) ? model.slice(planPrefix.length) : model;
}

export function modelRouting(env: NodeJS.ProcessEnv, model: string) {
  if (!model.startsWith(planPrefix)) return codexRouting(env);
  const command = fileURLToPath(new URL("../../bin/agent-console-plan", import.meta.url));
  const provider = {
    name: "ChatGPT plan",
    base_url: resource,
    wire_api: "responses",
    requires_openai_auth: false,
    supports_websockets: false,
    "auth.command": command,
    "auth.args": ["credential"],
    "auth.refresh_interval_ms": 60000,
  };
  const args = [
    "-c",
    'model_provider="agent_console_plan"',
    "-c",
    'model_reasoning_summary="detailed"',
  ];
  for (const [key, value] of Object.entries(provider))
    args.push("-c", "model_providers.agent_console_plan." + key + "=" + JSON.stringify(value));
  const routed = { ...env };
  delete routed.OPENAI_BASE_URL;
  if (process.env.AGENT_CONSOLE_DATA) routed.AGENT_CONSOLE_DATA = process.env.AGENT_CONSOLE_DATA;
  return { env: routed, args };
}
