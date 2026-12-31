import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ac-codex-models-"));
const binary = path.join(scratch, "bin");
fs.mkdirSync(binary);
Object.assign(process.env, {
  AGENT_CONSOLE_DATA: scratch,
  CODEX_HOME: scratch,
  AGENT_CONSOLE_ENV_FILES: path.join(scratch, "none"),
  PATH: binary + path.delimiter + process.env.PATH,
  CATALOG_FIXTURE: scratch,
});
fs.writeFileSync(
  path.join(scratch, "models_cache.json"),
  JSON.stringify({
    models: [
      null,
      {
        slug: "legacy",
        visibility: "list",
        supported_reasoning_levels: [{ effort: "low" }],
      },
    ],
  }),
);
fs.writeFileSync(
  path.join(binary, "codex"),
  String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const root = process.env.CATALOG_FIXTURE;
fs.appendFileSync(path.join(root, "launches"), "launched\n");
fs.writeFileSync(path.join(root, "child-pid"), String(process.pid));
process.on("SIGTERM", () => {
  fs.writeFileSync(path.join(root, "closed"), "closed");
  process.exit(0);
});
readline.createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (!message.id) return;
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({id:message.id,result:{}})+"\n");
    return;
  }
  if (fs.existsSync(path.join(root,"fail"))) {
    process.stdout.write(JSON.stringify({id:message.id,error:{message:"fixture failure"}})+"\n");
    return;
  }
  const result = message.params.cursor ? {models:[{id:"second",displayName:"Second model"}],nextCursor:null}
    : {data:[{id:"gpt-6.3-astra",displayName:"GPT-6.3 Astra",defaultReasoningEffort:"high",
      supportedReasoningEfforts:[{reasoningEffort:"low"},{reasoningEffort:"high"}]},
      {id:"hidden",hidden:true}],nextCursor:"page-two"};
  process.stdout.write(JSON.stringify({id:message.id,result})+"\n");
});
`,
  { mode: 0o700 },
);

try {
  const { codexModels, refreshCodexModels } = await import("../server/providers/codex-models.ts");
  assert.deepEqual(Object.keys(codexModels()), ["default", "legacy"]);
  const first = refreshCodexModels();
  assert.equal(refreshCodexModels(), first, "concurrent callers share discovery");
  assert.equal(await first, true);
  const details = codexModels();
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(scratch, "models_cache.json"), "utf8"))
      .models.filter(Boolean)
      .map((model: { slug: string }) => model.slug),
    ["legacy"],
    "discovery never rewrites Codex cache",
  );
  assert.throws(
    () => process.kill(Number(fs.readFileSync(path.join(scratch, "child-pid"), "utf8")), 0),
    { code: "ESRCH" },
    "discovery child exits before completion",
  );
  assert.deepEqual(Object.keys(details), ["default", "gpt-6.3-astra", "second"]);
  assert.equal(details["gpt-6.3-astra"].label, "GPT-6.3 Astra");
  assert.deepEqual(details["gpt-6.3-astra"].efforts, ["low", "high"]);
  assert.equal(details["gpt-6.3-astra"].defaultEffort, "high");
  assert.equal(fs.readFileSync(path.join(scratch, "launches"), "utf8"), "launched\n");
  const reloaded = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    const {codexModels}=await import(${JSON.stringify(new URL("../server/providers/codex-models.ts", import.meta.url).href)});
    console.log(JSON.stringify(Object.keys(codexModels())));
  `,
    ],
    { env: process.env, encoding: "utf8" },
  );
  assert.equal(reloaded.status, 0, reloaded.stderr);
  assert.deepEqual(JSON.parse(reloaded.stdout), Object.keys(details));
  fs.writeFileSync(path.join(scratch, "fail"), "fail");
  assert.equal(await refreshCodexModels(), false);
  assert.deepEqual(codexModels(), details, "failure preserves successful catalog");
  await checkPlan();
  const executablePath = process.env.PATH;
  process.env.PATH = path.join(scratch, "missing-bin");
  assert.equal(await refreshCodexModels(), false, "missing CLI preserves fallback");
  process.env.PATH = executablePath;
  assert.deepEqual(codexModels(), details);
  console.log(
    "PASS Codex catalog: legacy fallback, pagination, current versions, efforts, hidden filtering, single-flight, snapshot reload, failure retention, cleanup",
  );
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

async function checkPlan() {
  const { randomUUID } = await import("node:crypto");
  const { codexModels } = await import("../server/providers/codex-models.ts");
  const { accessToken, directory, storePlan, readPlan, updateModels, resource, issuer } =
    await import("../server/providers/plan-account.ts");
  const original = globalThis.fetch;
  fs.mkdirSync(directory, { mode: 0o700 });
  const replacement = randomUUID();
  const rotated = randomUUID();
  const previous = randomUUID();
  storePlan("session", { expires: 0, client_id: randomUUID(), refresh_token: previous });
  let refreshes = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url) === issuer + "/api/accounts/oauth/token") {
      refreshes++;
      assert.ok(options?.body instanceof URLSearchParams);
      assert.ok(options.body.get("refresh_token") === previous);
      return Response.json({ access_token: replacement, refresh_token: rotated, expires_in: 3600 });
    }
    assert.equal(String(url), resource + "/models");
    assert.ok(new Headers(options?.headers).get("authorization") === "Bearer " + replacement);
    return Response.json({
      models: [
        {
          slug: "gpt-6.3-astra",
          visibility: "list",
          display_name: "Sample",
          supported_reasoning_levels: [{ effort: "medium" }],
        },
        { slug: "hidden", visibility: "hide" },
      ],
    });
  };
  try {
    await updateModels(await accessToken());
    assert.ok((await accessToken()) === replacement);
    assert.equal(refreshes, 1);
    assert.ok(readPlan("session").refresh_token === rotated);
    assert.equal(fs.statSync(path.join(directory, "session")).mode & 0o777, 0o600);
    const models = codexModels();
    assert.equal(models["plan/gpt-6.3-astra"].label, "ChatGPT plan · Sample");
    assert.deepEqual(models["plan/gpt-6.3-astra"].efforts, ["medium"]);
    assert.ok(!models["plan/hidden"]);
    assert.ok(!JSON.stringify(models).includes(replacement));
    await checkRouting(directory);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function checkRouting(directory: string) {
  const { Threads } = await import("../server/threads.ts");
  const { codex } = await import("../server/providers/codex.ts");
  const { storePlan } = await import("../server/providers/plan-account.ts");
  const threads = new Threads(() => {});
  const create = (model?: string) =>
    threads.create({ provider: "codex", cwd: scratch, model, effort: "medium" });
  try {
    fs.writeFileSync(path.join(scratch, "auth.json"), "{}");
    const existing = threads.create({
      provider: "codex",
      cwd: scratch,
      model: "gpt-6.3-astra",
      effort: "high",
    });
    assert.equal(existing.model, "gpt-6.3-astra");
    storePlan("plan-only", true);
    assert.deepEqual(codex.models(), ["plan/gpt-6.3-astra"]);
    assert.equal(codex.defaultModel(), "plan/gpt-6.3-astra");
    assert.equal(existing.model, "gpt-6.3-astra");
    for (const input of [undefined, "default", "gpt-6.3-astra", "plan/gpt-6.3-astra"]) {
      const created = create(input);
      assert.equal(created.model, "plan/gpt-6.3-astra");
      assert.equal(created.effort, "medium");
      threads.update(created.id, { model: "gpt-6.3-astra" });
      assert.equal(created.model, "plan/gpt-6.3-astra");
    }
    assert.equal(threads.fork(existing.id).model, "plan/gpt-6.3-astra");
    assert.throws(() => create("missing"), /available ChatGPT plan/);
    fs.rmSync(path.join(directory, "session"));
    assert.equal(codex.status().ok, false);
    assert.throws(() => create(), /agent-console-plan login/);
    assert.throws(() => threads.fork(existing.id), /agent-console-plan login/);
  } finally {
    threads.shutdown();
  }
}
