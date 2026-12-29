// A slow `rtk gain` must not blank the dashboard: earlier numbers are served at once while the new scan runs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "ac-rtk-gain-"));
const bin = path.join(data, "bin");
const release = path.join(data, "release");
const file = path.join(data, "rtk-gain.json");
fs.mkdirSync(bin);
// The fake scan stays running until the test creates the release file, then prints its contents.
fs.writeFileSync(
  path.join(bin, "rtk"),
  `#!/bin/sh\nwhile [ ! -e "${release}" ]; do sleep 0.02; done\ncat "${release}"\n`,
  { mode: 0o755 },
);
Object.assign(process.env, {
  AGENT_CONSOLE_DATA: data,
  PATH: `${bin}:${process.env.PATH}`,
});
const now = Date.now();
const date = new Date(now).toISOString().slice(0, 10);
const gain = (saved: number) => ({ summary: {}, daily: [{ date, saved_tokens: saved }] });
const finishScan = (body: string) => {
  fs.writeFileSync(`${release}.tmp`, body);
  fs.renameSync(`${release}.tmp`, release);
};
const { dashboard } = await import("../server/analytics.ts");
const load = async () => (await dashboard(now - 86_400_000, now + 86_400_000)).rtk;
const until = async (check: () => boolean) => {
  for (let i = 0; i < 500 && !check(); i++) await sleep(10);
  assert.ok(check(), "the background scan finished");
};

try {
  // No earlier result: the page waits a bounded time, and the scan carries on after it gives up.
  mock.timers.enable({ apis: ["setTimeout"] });
  const first = load();
  await new Promise((resolve) => setImmediate(resolve));
  mock.timers.tick(8000);
  assert.equal(await first, null);
  mock.timers.reset();
  finishScan(JSON.stringify(gain(1)));
  await until(() => fs.existsSync(file));
  assert.equal((await load())?.daily[0].saved_tokens, 1);

  // Stale result: served at once with its own time, then replaced.
  fs.rmSync(release);
  mock.timers.enable({ apis: ["Date"], now: now + 120_000 });
  const stale = await load();
  assert.equal(stale?.daily[0].saved_tokens, 1);
  assert.ok(stale.at < now + 60_000);
  const before = fs.readFileSync(file, "utf8");
  finishScan(JSON.stringify(gain(2)));
  await until(() => fs.readFileSync(file, "utf8") !== before);
  assert.equal((await load())?.daily[0].saved_tokens, 2);

  // A failed scan keeps the last known numbers.
  finishScan("not json");
  mock.timers.setTime(now + 240_000);
  await load();
  await sleep(200);
  assert.equal((await load())?.daily[0].saved_tokens, 2);
  console.log("rtk-gain: ok");
} finally {
  mock.timers.reset();
  finishScan("");
  fs.rmSync(data, { recursive: true, force: true });
}
