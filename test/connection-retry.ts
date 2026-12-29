// A turn that dies on a connection error is resumed with exponential backoff, on a fresh process when its proxy is gone.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const data = fs.mkdtempSync(path.join(os.tmpdir(), "ac-connection-retry-"));
Object.assign(process.env, {
  AGENT_CONSOLE_DATA: data,
  AGENT_CONSOLE_ENV_FILES: path.join(data, "no-env"),
  AGENT_CONSOLE_BRAIN: path.join(data, "no-brain"),
  AGENT_CONSOLE_MOCK: "1",
  AGENT_CONSOLE_LABELS: "0",
});
process.env.AGENT_CONSOLE_AUTO_CONTINUE = "0";
const { Threads } = await import(pathToFileURL(path.join(root, "server/threads.ts")).href);
const { PROVIDERS } = await import(
  pathToFileURL(path.join(root, "server/providers/index.ts")).href
);
const { CONNECTION_RETRY_PROMPT } = await import(
  pathToFileURL(path.join(root, "server/connection-retry.ts")).href
);
const contexts = new Map<string, any>();
const sent: string[] = [];
const compactions: string[] = [];
let starts = 0;
PROVIDERS.set("retry-fixture", {
  id: "retry-fixture",
  label: "Retry fixture",
  modes: ["plan"],
  defaultMode: "plan",
  models: () => ["fixture"],
  defaultModel: () => "fixture",
  status: () => ({ ok: true }),
  start(thread: any, ctx: any) {
    starts++;
    contexts.set(thread.id, ctx);
    return {
      alive: true,
      send(text: string) {
        sent.push(text);
      },
      compact(instructions: string) {
        compactions.push(instructions);
      },
      interrupt() {},
      abort() {},
      kill() {},
    };
  },
});
mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
const notices: any[] = [];
const threads = new Threads(
  () => {},
  (notice: any) => notices.push(notice),
);
const REFUSED =
  "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)";
const retries = () => sent.filter((text) => text === CONNECTION_RETRY_PROMPT).length;
const emit = (threadId: string, event: any) => contexts.get(threadId).event(event);
const fail = (threadId: string, result = REFUSED) =>
  emit(threadId, { type: "result", subtype: "success", is_error: true, result });
function start(title: string) {
  const thread = threads.create({ provider: "retry-fixture", cwd: data, title });
  threads.send(thread.id, "go");
  return thread;
}

try {
  const thread = start("backoff");
  for (const [index, seconds] of [5, 10, 20, 40, 80, 160, 300, 300].entries()) {
    fail(thread.id);
    mock.timers.tick(seconds * 1000 - 1);
    assert.equal(retries(), index, `attempt ${index + 1} waits ${seconds} s`);
    mock.timers.tick(1);
    assert.equal(retries(), index + 1);
    assert.equal(threads.get(thread.id).status, "running");
  }
  assert.equal(notices.length, 0, "no failure notice while retrying");
  fail(thread.id);
  mock.timers.tick(3_600_000);
  assert.equal(retries(), 8, "gives up after the last attempt");
  assert.equal(notices.length, 1, "giving up notifies the user");

  const recovered = start("recovers");
  fail(recovered.id);
  mock.timers.tick(5_000);
  emit(recovered.id, { type: "result", subtype: "success" });
  assert.equal(threads.get(recovered.id).connectionRetry, undefined, "success resets the backoff");

  let before = retries();
  const other = start("other error");
  fail(other.id, "API Error: 400 invalid request");
  const stopped = start("stopped");
  fail(stopped.id);
  threads.abort(stopped.id);
  const manual = start("user continues");
  fail(manual.id);
  threads.send(manual.id, "again");
  mock.timers.tick(3_600_000);
  assert.equal(retries(), before, "other errors, Stop and a user message do not retry");

  const stale = start("dead proxy");
  emit(stale.id, {
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [{ task_id: "sub" }],
  });
  (threads as any).live.get(stale.id).proxyUrl = "http://127.0.0.1:1";
  fail(stale.id);
  before = starts;
  mock.timers.tick(5_000);
  assert.equal(starts, before + 1, "a dead proxy address gets a fresh process despite background");

  const compacting = start("compaction");
  emit(compacting.id, { type: "result", subtype: "success" });
  threads.compact(compacting.id, "keep names");
  before = retries();
  fail(compacting.id, `Error during compaction: ${REFUSED}`);
  assert.equal(threads.get(compacting.id).operation, undefined);
  mock.timers.tick(5_000);
  assert.deepEqual(compactions, ["keep names", "keep names"], "a failed compaction runs again");
  assert.equal(threads.get(compacting.id).operation, "compact");
  assert.equal(retries(), before, "a compaction retry sends no continue prompt");

  (threads as any).live.get(compacting.id).proxyUrl = "http://127.0.0.1:1";
  threads.proxyLatched();
  before = starts;
  mock.timers.tick(10_000);
  assert.equal(compactions.length, 3, "a dead proxy restarts the compaction, second wait 10 s");
  assert.equal(starts, before + 1, "on a fresh process");
  threads.proxyLatched();
  assert.equal(threads.get(compacting.id).status, "running", "a direct compaction is left alone");
  emit(compacting.id, { type: "system", subtype: "compact_boundary" });
  emit(compacting.id, { type: "result", subtype: "success" });
  assert.equal(threads.get(compacting.id).connectionRetry, undefined);
  mock.timers.tick(3_600_000);
  assert.equal(compactions.length, 3, "success ends the retries");

  threads.compact(compacting.id, "", true);
  fail(compacting.id);
  mock.timers.tick(3_600_000);
  assert.equal(compactions.length, 4, "an automatic idle compaction is never retried");
  console.log("PASS connection failures retry with exponential backoff");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  fs.rmSync(data, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode ?? 0), 50);
}
