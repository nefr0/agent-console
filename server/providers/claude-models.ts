import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { normalizeClaudeAccount } from "./claude-accounts.ts";
import { claudeAccountEnv, claudeRoutingEnv } from "./claude-env.ts";

export type ClaudeModelDetail = {
  label: string;
  description?: string;
  efforts: string[];
  defaultEffort?: string;
};
export type ClaudeCatalog = {
  models: string[];
  modelDetails: Record<string, ClaudeModelDetail>;
  defaultModel: string;
};
interface NativeModel {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}
const aliases = ["sonnet", "opus", "haiku", "fable"];
const catalogs = new Map<string, NativeModel[]>();
const refreshing = new Map<string, Promise<boolean>>();
const snapshotFile = (account: string, prefix = "claude-models") =>
  path.join(
    process.env.AGENT_CONSOLE_DATA || path.join(os.homedir(), ".config", "agent-console"),
    `${prefix}-${account}.json`,
  );
// Keep manually verified IDs separate from the snapshot replaced by CLI discovery.
function extraModels(account: string, native: NativeModel[]): NativeModel[] {
  let values: unknown;
  try {
    values = JSON.parse(fs.readFileSync(snapshotFile(account, "claude-extra-models"), "utf8"));
  } catch {
    return [];
  }
  if (!Array.isArray(values)) return [];
  const seen = new Set(native.flatMap((model) => [model.value, model.resolvedModel]));
  const extra: NativeModel[] = [];
  for (const value of new Set(values)) {
    if (typeof value !== "string" || seen.has(value)) continue;
    const match = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?$/.exec(value);
    if (!match) continue;
    const family = match[1];
    const version = match.slice(2).filter(Boolean).join(".");
    extra.push({
      value,
      displayName: `${family[0].toUpperCase()}${family.slice(1)} ${version}`,
      description: "Pinned version",
    });
  }
  return extra;
}
function parseModels(raw: unknown): NativeModel[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (model): model is NativeModel =>
        !!model && typeof model.value === "string" && typeof model.displayName === "string",
    )
    .map((model) => ({
      value: model.value,
      resolvedModel: typeof model.resolvedModel === "string" ? model.resolvedModel : undefined,
      displayName: model.displayName,
      description: typeof model.description === "string" ? model.description : undefined,
      supportsEffort: model.supportsEffort === true,
      supportedEffortLevels: Array.isArray(model.supportedEffortLevels)
        ? model.supportedEffortLevels.filter(
            (effort): effort is string => typeof effort === "string",
          )
        : [],
    }));
}
function nativeModels(account: string): NativeModel[] {
  const cached = catalogs.get(account);
  if (cached) return cached;
  try {
    const models = parseModels(JSON.parse(fs.readFileSync(snapshotFile(account), "utf8")).models);
    if (models.length) {
      catalogs.set(account, models);
      return models;
    }
  } catch {}
  return aliases.map((value) => ({
    value,
    displayName: value[0].toUpperCase() + value.slice(1),
    supportsEffort: value !== "haiku",
    supportedEffortLevels:
      value === "haiku" ? [] : ["low", "medium", "high", "xhigh", "max", "ultracode"],
  }));
}
function aliasTarget(model: string, models: NativeModel[]): string {
  if (models.some((native) => native.value === model) || !aliases.includes(model)) return model;
  return (
    models.find(
      (native) =>
        (native.resolvedModel || native.value).startsWith(`claude-${model}-`) &&
        native.value !== "default",
    )?.value || model
  );
}
export function resolveClaudeModel(model: string, account?: string): string {
  return aliasTarget(model, nativeModels(normalizeClaudeAccount(account)));
}
function modelLabel(model: NativeModel): string {
  const summary = model.description?.split(" · ")[0];
  const version = model.resolvedModel?.match(/-(\d+)-(\d+)(?:$|\[)/);
  const name =
    summary && /\d/.test(summary)
      ? summary
      : version
        ? `${model.displayName} ${version[1]}.${version[2]}`
        : model.displayName;
  return model.value === "default" && name !== model.displayName ? `Default (${name})` : name;
}
export function claudeCatalog(account?: string): ClaudeCatalog {
  const selected = normalizeClaudeAccount(account);
  const native = nativeModels(selected);
  const options = [...native, ...extraModels(selected, native)];
  const modelDetails: Record<string, ClaudeModelDetail> = {};
  for (const model of options)
    modelDetails[model.value] = {
      label: modelLabel(model),
      description: model.description,
      efforts: model.supportsEffort ? model.supportedEffortLevels || [] : [],
    };
  for (const alias of aliases) {
    const target = aliasTarget(alias, native);
    if (modelDetails[target]) modelDetails[alias] ||= modelDetails[target];
  }
  const preferred = aliasTarget("opus", native);
  const models = options.map((model) => model.value);
  return { models, modelDetails, defaultModel: models.includes(preferred) ? preferred : models[0] };
}
export function claudeAcceptedModels(account?: string): string[] {
  return Object.keys(claudeCatalog(account).modelDetails);
}
function terminateGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {}
}
async function closeChild(child: ReturnType<typeof spawn>): Promise<void> {
  if (!child.pid) return;
  terminateGroup(child, "SIGTERM");
  if (child.exitCode !== null || child.signalCode !== null) {
    terminateGroup(child, "SIGKILL");
    return;
  }
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => terminateGroup(child, "SIGKILL"), 1000);
    child.once("close", () => {
      clearTimeout(timeout);
      terminateGroup(child, "SIGKILL");
      resolve();
    });
  });
}
function catalogResponse(line: string): NativeModel[] | undefined {
  let message: {
    type?: string;
    response?: { request_id?: string; subtype?: string; response?: { models?: unknown } };
  };
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (message.type !== "control_response" || message.response?.request_id !== "catalog")
    return undefined;
  const models = parseModels(message.response?.response?.models);
  if (message.response?.subtype !== "success" || !models.length)
    throw new Error("Invalid Claude catalog.");
  return models;
}
function readCatalog(child: ChildProcessWithoutNullStreams): Promise<NativeModel[]> {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    const timeout = setTimeout(() => finish(new Error("Claude catalog timed out.")), 20_000);
    let received = 0;
    let complete = false;
    const finish = (error?: Error, models?: NativeModel[]) => {
      if (complete) return;
      complete = true;
      clearTimeout(timeout);
      lines.close();
      if (error) reject(error);
      else resolve(models || []);
    };
    child.once("error", () => finish(new Error("Claude catalog launch failed.")));
    child.once("exit", () => finish(new Error("Claude catalog exited.")));
    child.stdin.on("error", () => finish(new Error("Claude catalog input closed.")));
    lines.on("line", (line) => {
      received += line.length;
      if (received > 4 * 1024 * 1024) return finish(new Error("Claude catalog too large."));
      try {
        const models = catalogResponse(line);
        if (models) finish(undefined, models);
      } catch {
        finish(new Error("Invalid Claude catalog."));
      }
    });
    child.stdin.write(
      `${JSON.stringify({ type: "control_request", request_id: "catalog", request: { subtype: "initialize" } })}\n`,
    );
  });
}
async function discover(account: string): Promise<boolean> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-catalog-"));
  const child = spawn(
    "claude",
    [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--settings",
      '{"disableAllHooks":true}',
      "--tools",
      "",
    ],
    {
      cwd: directory,
      env: claudeAccountEnv(account, claudeRoutingEnv(process.env)),
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  try {
    const models = await readCatalog(child);
    catalogs.set(account, models);
    const filename = snapshotFile(account);
    try {
      fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${filename}.tmp`, JSON.stringify({ models }), { mode: 0o600 });
      fs.renameSync(`${filename}.tmp`, filename);
    } catch {}
    return true;
  } catch {
    return false;
  } finally {
    child.stdin?.end();
    await closeChild(child);
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
export function refreshClaudeModels(account?: string): Promise<boolean> {
  const selected = normalizeClaudeAccount(account);
  let pending = refreshing.get(selected);
  if (!pending) {
    pending = discover(selected).finally(() => {
      refreshing.delete(selected);
    });
    refreshing.set(selected, pending);
  }
  return pending;
}
