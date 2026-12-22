import { headroom } from "../headroom.ts";
import { claudeConfigDir, normalizeClaudeAccount } from "./claude-accounts.ts";

export function claudeAccountEnv(account?: string, source = process.env): NodeJS.ProcessEnv {
  const environment = { ...source };
  if (normalizeClaudeAccount(account) === "nefro")
    environment.CLAUDE_CONFIG_DIR = claudeConfigDir(account, source);
  for (const name of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDECODE",
  ])
    delete environment[name];
  return environment;
}

export function claudeRoutingEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment = { ...source };
  if (environment.ANTHROPIC_BASE_URL?.replace(/\/+$/, "") === headroom.state().url)
    delete environment.ANTHROPIC_BASE_URL;
  const proxy = headroom.url();
  if (proxy && !environment.ANTHROPIC_BASE_URL) environment.ANTHROPIC_BASE_URL = proxy;
  return environment;
}
