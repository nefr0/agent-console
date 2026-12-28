// More menu > Force restart: asks first, then launches the deploy script with --force. Scratch mock server and run folder;
// the release build is a script that never ends, so nothing is ever deployed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "ac-force-restart-"));
const run = path.join(data, "run");
const port = "7097";
const base = `http://127.0.0.1:${port}`;
const release = path.join(data, "release.mjs");
fs.writeFileSync(release, "setInterval(() => {}, 1000);\n");
process.env.AGENT_CONSOLE_DATA = data;
const { makeToken } = await import("../server/auth.ts");
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PORT: port,
  AGENT_CONSOLE_RUN: run,
  AGENT_CONSOLE_HOME: path.join(data, "app"),
  AGENT_CONSOLE_REPO: data,
  AGENT_CONSOLE_RELEASE_SCRIPT: release,
  AGENT_CONSOLE_MOCK: "1",
  AGENT_CONSOLE_HEADROOM: "0",
  AGENT_CONSOLE_WARM_MAX: "0",
};
delete env.AGENT_CONSOLE_PID_FILE;

async function eventually<T>(read: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
  for (let i = 0; i < 200; i++) {
    const value = await Promise.resolve()
      .then(read)
      .catch(() => null);
    if (value) return value as NonNullable<T>;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const server = spawn(process.execPath, ["server/index.ts"], { env, stdio: "ignore" });
const browser = await chromium.launch();
let deployPid = 0;
try {
  await eventually(async () => (await fetch(base)).status < 500, "scratch server");
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  await context.addCookies([
    { name: "__Host-ac_session", value: makeToken(), domain: "127.0.0.1", path: "/", secure: true },
  ]);
  const page = await context.newPage();
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.url() === `${base}/restart`) posts.push(request.postData() ?? "");
  });
  await page.goto(base);
  let accept = false;
  const questions: string[] = [];
  page.on("dialog", (dialog) => {
    questions.push(dialog.message());
    return accept ? dialog.accept() : dialog.dismiss();
  });
  const choose = async () => {
    await page.locator("#side-more").click();
    await page.getByText("Force restart…").click();
  };

  await choose();
  assert.match(questions[0], /Force restart the server now\? No thread is running\./);
  assert.deepEqual(posts, [], "a dismissed question sends nothing");

  accept = true;
  await choose();
  await page.getByText("Force restart started.").waitFor();
  assert.deepEqual(posts, ['{"force":true}']);
  const state = await eventually(
    () => JSON.parse(fs.readFileSync(path.join(run, "idle-restart.state"), "utf8")),
    "the deploy script to start",
  );
  deployPid = state.pid;
  assert.match(fs.readFileSync(`/proc/${deployPid}/cmdline`, "utf8"), /--force/);
  console.log("Force restart UI checks passed.");
} finally {
  if (deployPid) process.kill(deployPid, "SIGTERM"); // also ends its release build
  await browser.close();
  server.kill("SIGTERM");
  if (server.exitCode === null) await once(server, "exit");
  fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
