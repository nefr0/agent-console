import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { CodexRpc } from "./codex-app-rpc.ts";
import { planPrefix } from "./codex-routing.ts";
import { childEnv } from "./env.ts";
import { directory, readPlan } from "./plan-account.ts";

interface CachedModel {
  slug: string;
  display_name?: string;
  description?: string;
  visibility: string;
  supported_reasoning_levels?: { effort: string }[];
  default_reasoning_level?: string;
}
interface ListedModel {
  id: string;
  displayName?: string;
  description?: string;
  hidden?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  defaultReasoningEffort?: string;
}
let catalog: CachedModel[] | undefined;
let refreshing: Promise<boolean> | undefined;
const snapshotFile = () =>
  path.join(
    process.env.AGENT_CONSOLE_DATA || path.join(os.homedir(), ".config", "agent-console"),
    "codex-models.json",
  );
function readModels(filename: string): CachedModel[] | undefined {
  try {
    const models = JSON.parse(fs.readFileSync(filename, "utf8")).models;
    if (!Array.isArray(models)) return undefined;
    const valid = models.filter(
      (model: CachedModel | null) => model && typeof model.slug === "string",
    );
    return valid.length ? valid : undefined;
  } catch {
    return undefined;
  }
}

// Read only the public model metadata from the CLI's account-specific cache. Never expose prompts or auth data.
export function codexModels() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  let models: CachedModel[] = [];
  try {
    models =
      catalog ??
      readModels(snapshotFile()) ??
      readModels(path.join(home, "models_cache.json")) ??
      [];
  } catch {}
  const details: Record<
    string,
    { label: string; description?: string; efforts: string[]; defaultEffort?: string }
  > = {};
  details.default = {
    label: "CLI default",
    description:
      "Inherits Codex configuration, project overrides and CLI defaults. Select a model to pin it for this thread.",
    efforts: [],
  };
  for (const model of models) {
    if (model.visibility !== "list" || typeof model.slug !== "string") continue;
    details[model.slug] = {
      label: model.display_name || model.slug,
      description: model.description,
      efforts: (Array.isArray(model.supported_reasoning_levels)
        ? model.supported_reasoning_levels
        : []
      )
        .map((entry) => entry?.effort)
        .filter((effort): effort is string => typeof effort === "string"),
      defaultEffort: model.default_reasoning_level,
    };
  }
  for (const modelId of (process.env.AGENT_CONSOLE_CODEX_MODELS || "")
    .split(",")
    .map((modelId) => modelId.trim())
    .filter(Boolean)) {
    details[modelId] ||= {
      label: modelId,
      description: "Configured model; supported effort levels are unknown.",
      efforts: [],
    };
  }
  const known = Object.entries(details)
    .filter(([modelId, details]) => modelId !== "default" && details.efforts.length)
    .map(([, details]) => details.efforts);
  details.default.efforts = known.length
    ? known[0].filter((effort) => known.every((levels) => levels.includes(effort)))
    : [];
  for (const model of planModels()) {
    details[planPrefix + model.slug] = {
      label: "ChatGPT plan · " + (model.display_name || model.slug),
      description:
        "Uses ChatGPT plan access through the Responses API and requests detailed reasoning summaries.",
      efforts: (model.supported_reasoning_levels || []).map((level) => level.effort),
      defaultEffort: model.default_reasoning_level,
    };
  }
  return details;
}

export function planOnly() {
  return fs.existsSync(path.join(directory, "plan-only"));
}

export function planChoices() {
  if (!fs.existsSync(path.join(directory, "session"))) return [];
  return planModels().map((model) => planPrefix + model.slug);
}

export function planSelection(requested?: string) {
  const available = planChoices();
  if (!available.length) throw new Error("Run agent-console-plan login to connect a ChatGPT plan.");
  if (!requested || requested === "default") return available[0];
  const selected = requested.startsWith(planPrefix) ? requested : planPrefix + requested;
  if (!available.includes(selected)) throw new Error("Choose an available ChatGPT plan model.");
  return selected;
}

function planModels(): CachedModel[] {
  try {
    const models = readPlan("models");
    return Array.isArray(models) ? models : [];
  } catch {
    return [];
  }
}

function normalizeModels(models: ListedModel[]): CachedModel[] {
  return models
    .filter((model) => !model.hidden && typeof model.id === "string")
    .map((model) => ({
      slug: model.id,
      display_name: model.displayName || model.id,
      description: model.description,
      visibility: "list",
      supported_reasoning_levels: (model.supportedReasoningEfforts || []).map((effort) => ({
        effort: effort.reasoningEffort,
      })),
      default_reasoning_level: model.defaultReasoningEffort,
    }));
}

async function listModels(rpc: CodexRpc, initialized: () => void): Promise<CachedModel[]> {
  await rpc.request("initialize", {
    clientInfo: { name: "agent_console_models", version: "1.0.0" },
  });
  initialized();
  const models: ListedModel[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const response = await rpc.request("model/list", { includeHidden: false, limit: 100, cursor });
    const page = response?.data ?? response?.models;
    if (!Array.isArray(page)) throw new Error("Invalid Codex model catalog.");
    models.push(...page);
    cursor = response.nextCursor || undefined;
    if (cursor && cursors.has(cursor)) throw new Error("Repeated Codex model cursor.");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  const normalized = normalizeModels(models);
  if (!normalized.length) throw new Error("Empty Codex model catalog.");
  return normalized;
}

async function discoverModels(): Promise<boolean> {
  const child = spawn("codex", ["app-server", "--stdio"], {
    env: childEnv(),
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  const rpc = new CodexRpc((line) => child.stdin.write(`${line}\n`));
  const reject = () => {
    rpc.open = false;
    rpc.rejectAll({ code: child.exitCode, signal: child.signalCode, aborted: false, stderr: "" });
  };
  child.once("error", reject);
  child.once("exit", reject);
  child.stdin.on("error", reject);
  let received = 0;
  lines.on("line", (line) => {
    received += line.length;
    if (received > 4 * 1024 * 1024) return reject();
    try {
      rpc.settle(JSON.parse(line));
    } catch {}
  });
  const timeout = setTimeout(reject, 20_000);
  try {
    const models = await listModels(rpc, () =>
      child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`),
    );
    catalog = models;
    const filename = snapshotFile();
    try {
      fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${filename}.tmp`, JSON.stringify({ models }), { mode: 0o600 });
      fs.renameSync(`${filename}.tmp`, filename);
    } catch {}
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    reject();
    lines.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const forceKill = setTimeout(() => child.kill("SIGKILL"), 1000);
        child.once("close", () => {
          clearTimeout(forceKill);
          resolve();
        });
        child.kill("SIGTERM");
      });
    }
  }
}

export function refreshCodexModels(): Promise<boolean> {
  refreshing ??= discoverModels().finally(() => {
    refreshing = undefined;
  });
  return refreshing;
}
