import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ac-claude-models-"));
const binary = path.join(scratch, "bin");
fs.mkdirSync(binary);
Object.assign(process.env, {
  AGENT_CONSOLE_DATA: scratch,
  AGENT_CONSOLE_RUN: path.join(scratch, "run"),
  AGENT_CONSOLE_ENV_FILES: path.join(scratch, "none"),
  AGENT_CONSOLE_BRAIN: path.join(scratch, "none"),
  AGENT_CONSOLE_HEADROOM: "0",
  PATH: binary + path.delimiter + process.env.PATH,
  CATALOG_FIXTURE: scratch,
  ANTHROPIC_API_KEY: "offline-fixture",
  CLAUDECODE: "offline-fixture",
});
fs.writeFileSync(path.join(scratch, "claude-models-sunny.json"), '{"models":[null,{}]}');
fs.writeFileSync(
  path.join(binary, "claude"),
  String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const root = process.env.CATALOG_FIXTURE;
const account = String(process.env.CLAUDE_CONFIG_DIR || "").endsWith(".claude-nefro") ? "nefro" : "sunny";
fs.appendFileSync(path.join(root,"launches"), account+"\n");
fs.writeFileSync(path.join(root,account+"-pid"),String(process.pid));
fs.writeFileSync(path.join(root,"environment"),JSON.stringify({
  key: !!process.env.ANTHROPIC_API_KEY, nested: !!process.env.CLAUDECODE, account,
  args:process.argv.slice(2),cwd:process.cwd()
}));
readline.createInterface({input:process.stdin}).on("line",line=>{
 const request=JSON.parse(line);
 if(request.type!=="control_request" || request.request.subtype!=="initialize")process.exit(2);
 const models=[null,{}, {value:"opus",resolvedModel:"claude-opus-5-6",displayName:"Opus",description:"Opus 5.6 · Native",supportsEffort:true,supportedEffortLevels:["medium","high"]},
 {value:account==="sunny"?"claude-fable-5-1[1m]":"fable",resolvedModel:account==="sunny"?"claude-fable-5-1":"claude-fable-5-2",displayName:"Fable",description:account==="sunny"?"Fable 5.1 · Native":"Fable 5.2 · Native",supportsEffort:true,supportedEffortLevels:["low","high"]},
 {value:"haiku",resolvedModel:"claude-haiku-5-5",displayName:"Haiku",description:"Haiku 5.5 · Native",supportsEffort:true,supportedEffortLevels:["low","medium","high",null]},
 {value:"sonnet",displayName:"Sonnet",supportedEffortLevels:{invalid:true}}];
 const response={type:"control_response",response:{request_id:request.request_id,subtype:fs.existsSync(path.join(root,"fail"))?"error":"success",response:{models}}};
 process.stdout.write(JSON.stringify(response)+"\n");
});
`,
  { mode: 0o700 },
);
try {
  const { claudeCatalog, claudeAcceptedModels, resolveClaudeModel, refreshClaudeModels } =
    await import("../server/providers/claude-models.ts");
  assert.equal(
    claudeCatalog().modelDetails.opus.label,
    "Opus",
    "corrupt snapshot uses unversioned fallback",
  );
  const extras = path.join(scratch, "claude-extra-models-sunny.json");
  fs.writeFileSync(extras, "invalid");
  assert.ok(!claudeCatalog().models.includes("claude-opus-5-5"));
  fs.writeFileSync(
    extras,
    JSON.stringify([
      "claude-opus-5-5",
      "claude-opus-5-5",
      "claude-opus-5-6",
      "claude-sonnet-5",
      null,
      "--invalid",
    ]),
  );
  const first = refreshClaudeModels();
  assert.equal(refreshClaudeModels("sunny"), first);
  assert.deepEqual(await Promise.all([first, refreshClaudeModels("nefro")]), [true, true]);
  assert.equal(claudeCatalog().modelDetails.fable.label, "Fable 5.1");
  assert.equal(claudeCatalog("nefro").modelDetails.fable.label, "Fable 5.2");
  assert.equal(resolveClaudeModel("fable"), "claude-fable-5-1[1m]");
  assert.equal(resolveClaudeModel("fable", "nefro"), "fable");
  assert.ok(claudeAcceptedModels().includes("fable"));
  assert.ok(!claudeCatalog().models.includes("fable"));
  assert.deepEqual(claudeCatalog().modelDetails.haiku.efforts, ["low", "medium", "high"]);
  const pinned = "claude-opus-5-5";
  assert.deepEqual(claudeCatalog().models.slice(4), [pinned, "claude-sonnet-5"]);
  assert.equal(claudeCatalog().modelDetails[pinned].label, "Opus 5.5");
  assert.equal(claudeCatalog().modelDetails["claude-sonnet-5"].label, "Sonnet 5");
  assert.equal(claudeCatalog().defaultModel, "opus");
  assert.ok(claudeAcceptedModels().includes(pinned));
  assert.ok(!claudeAcceptedModels("nefro").includes(pinned));
  const environment = JSON.parse(fs.readFileSync(path.join(scratch, "environment"), "utf8"));
  assert.equal(environment.key, false);
  assert.equal(environment.nested, false);
  assert.ok(environment.args.includes("--no-session-persistence"));
  assert.ok(environment.args.includes('{"disableAllHooks":true}'));
  assert.ok(environment.args.includes('{"mcpServers":{}}'));
  for (const account of ["sunny", "nefro"])
    assert.throws(
      () => process.kill(Number(fs.readFileSync(path.join(scratch, `${account}-pid`), "utf8")), 0),
      { code: "ESRCH" },
    );
  const { claudeStartArgs, claudeAdvisorArgs, configureClaude } = await import(
    "../server/providers/claude.ts"
  );
  const args = claudeStartArgs({
    id: "fixture",
    provider: "claude",
    model: "fable",
    mode: "plan",
    cwd: scratch,
    claudeAccount: "sunny",
  });
  assert.equal(args[args.indexOf("--model") + 1], "claude-fable-5-1[1m]");
  const pinnedArgs = claudeStartArgs({
    id: "pinned",
    provider: "claude",
    model: pinned,
    mode: "plan",
    cwd: scratch,
    claudeAccount: "sunny",
  });
  assert.equal(pinnedArgs[pinnedArgs.indexOf("--model") + 1], pinned);
  assert.deepEqual(claudeAdvisorArgs("fable"), ["--advisor", "claude-fable-5-1[1m]"]);
  const requests: string[] = [];
  configureClaude(
    { requests: 0, proc: { write: (line: string) => requests.push(line) } },
    { model: "opus", mode: "plan" },
    { model: "fable", mode: "plan" },
    "sunny",
  );
  assert.equal(JSON.parse(requests[0]).request.model, "claude-fable-5-1[1m]");
  const reloaded = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const {claudeCatalog}=await import(${JSON.stringify(new URL("../server/providers/claude-models.ts", import.meta.url).href)});console.log(claudeCatalog().modelDetails.fable.label)`,
    ],
    { env: process.env, encoding: "utf8" },
  );
  assert.equal(reloaded.status, 0, reloaded.stderr);
  assert.equal(reloaded.stdout.trim(), "Fable 5.1");
  fs.writeFileSync(path.join(scratch, "fail"), "fail");
  assert.equal(await refreshClaudeModels(), false);
  assert.equal(claudeCatalog().modelDetails.fable.label, "Fable 5.1");
  mock.timers.enable({ apis: ["setTimeout"] });
  const timedOut = refreshClaudeModels();
  mock.timers.tick(20_000);
  assert.equal(await timedOut, false);
  mock.timers.reset();
  console.log(
    "PASS Claude catalogs: isolated accounts, native capabilities, alias model/advisor/configure, snapshots, corruption, errors, timeout, subprocess cleanup",
  );
} finally {
  mock.timers.reset();
  fs.rmSync(scratch, { recursive: true, force: true });
}
