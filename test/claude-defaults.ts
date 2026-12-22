// Claude's new-thread defaults: opus, bypassPermissions, medium effort (issue #409). Offline, mock provider on.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "ac-claude-defaults-"));
Object.assign(process.env, {
  AGENT_CONSOLE_DATA: data,
  AGENT_CONSOLE_ENV_FILES: path.join(data, "no-env"),
  AGENT_CONSOLE_BRAIN: path.join(data, "no-brain"),
  AGENT_CONSOLE_MOCK: "1",
  AGENT_CONSOLE_LABELS: "0",
});
const nativeModel = (value: string, family: string, version: string) => ({
  value,
  resolvedModel: `claude-${family}-${version.replace(".", "-")}`,
  displayName: family[0].toUpperCase() + family.slice(1),
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high"],
});
for (const account of ["sunny", "nefro"])
  fs.writeFileSync(
    path.join(data, `claude-models-${account}.json`),
    JSON.stringify({
      models: [
        nativeModel("sonnet", "sonnet", "9.1"),
        nativeModel("opus", "opus", "9.1"),
        nativeModel("haiku", "haiku", "8.1"),
        nativeModel(`${account}-fable`, "fable", account === "sunny" ? "7.1" : "7.2"),
      ],
    }),
  );
const { Threads } = await import("../server/threads.ts");
const { providerInfo } = await import("../server/providers/index.ts");
const threads = new Threads(() => {});

const fresh = threads.create({ provider: "claude", cwd: data });
assert.deepEqual([fresh.model, fresh.mode, fresh.effort], ["opus", "bypassPermissions", "medium"]);
console.log("PASS  create with no effort: opus/bypassPermissions/medium");

assert.equal(
  threads.create({ provider: "claude", cwd: data, effort: "default" }).effort,
  "default",
);
console.log("PASS  explicit default effort stays default");

assert.equal(threads.create({ provider: "claude", cwd: data, model: "haiku" }).effort, "medium");
console.log("PASS  native Haiku effort metadata supplies medium default");

assert.equal(providerInfo().find((p) => p.id === "claude")?.defaultEffort, "medium");
console.log("PASS  providerInfo exposes defaultEffort");

const claudeInfo = providerInfo().find((provider) => provider.id === "claude");
assert.ok(claudeInfo?.modelDetails);
assert.equal(claudeInfo.modelDetails.fable.label, "Fable 7.1");
assert.equal(claudeInfo.modelDetails["sunny-fable"].label, "Fable 7.1");
assert.deepEqual(claudeInfo.models, ["sonnet", "opus", "haiku", "sunny-fable"]);
const nefroInfo = claudeInfo.accounts?.find((account) => account.id === "nefro");
assert.equal(nefroInfo?.modelDetails.fable.label, "Fable 7.2");
assert.deepEqual(nefroInfo?.models, ["sonnet", "opus", "haiku", "nefro-fable"]);
assert.equal(nefroInfo?.defaultModel, "opus");
console.log("PASS  providerInfo exposes native account models plus historical alias metadata");

const mockThread = threads.create({ provider: "mock", cwd: data });
const forked = threads.fork(mockThread.id, "claude");
assert.deepEqual([forked.model, forked.effort], ["opus", "medium"]);
console.log("PASS  fork from another agent into Claude gets medium");

const same = threads.fork(threads.create({ provider: "claude", cwd: data, effort: "high" }).id);
assert.equal(same.effort, "high");
console.log("PASS  same-agent fork keeps source effort");
process.exit(0);
