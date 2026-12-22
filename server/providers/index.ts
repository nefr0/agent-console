import { claude } from "./claude.ts";
import { claudeAccounts } from "./claude-accounts.ts";
import { claudeCatalog } from "./claude-models.ts";
import { codex } from "./codex.ts";
import { mock } from "./mock.ts";
import { pi } from "./pi.ts";
import type { Provider } from "./types.ts";

export { refreshClaudeModels } from "./claude-models.ts";
export { refreshCodexModels } from "./codex-models.ts";
export { refreshPiModels } from "./pi.ts";
export * from "./types.ts";

const all: Provider[] = [
  claude,
  pi,
  codex,
  ...(process.env.AGENT_CONSOLE_MOCK === "1" ? [mock] : []),
];
export const PROVIDERS = new Map(all.map((p) => [p.id, p]));
export const DEFAULT_PROVIDER = "claude";

// Effort a fresh thread starts on: the provider's default when the model lists it, else "default" (inherit)
export function startEffort(prov: Provider, model: string, account?: string): string {
  const want = prov.defaultEffort;
  return want && prov.modelDetails?.(account)[model]?.efforts.includes(want) ? want : "default";
}

export const providerInfo = () =>
  all.map((p) => ({
    id: p.id,
    label: p.label,
    modes: p.modes,
    defaultMode: p.defaultMode,
    note: p.note,
    steer: !!p.steer,
    advisors: p.advisors ?? [],
    models: p.id === "claude" ? claudeCatalog().models : p.models(),
    modelDetails: p.id === "claude" ? claudeCatalog().modelDetails : p.modelDetails?.(),
    defaultModel: p.id === "claude" ? claudeCatalog().defaultModel : p.defaultModel(),
    defaultEffort: p.defaultEffort,
    ...(p.id === "claude"
      ? {
          accounts: claudeAccounts().map((account) => ({
            ...account,
            ...claudeCatalog(account.id),
          })),
        }
      : {}),
    ...p.status(),
  }));
