// Voice output: the Speech engine with a fake worker (WAV packing, cancellation, status), HTTP guards on
// /api/voice/speak against a scratch server with no model, and the real Piper model when installed.
// Run: node test/voice-speak.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MAX_TTS_CHARS, Speech, TTS_ONNX_FILE, ttsDir, ttsInstalled } from "../server/voice-tts.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-console-speak-"));

// --- Speech with a fake worker: same message protocol as server/voice-tts-worker.ts
const SAMPLE_RATE = 24_000;
const calls = path.join(scratch, "calls.log");
const fakeWorker = path.join(scratch, "fake-tts-worker.mjs");
fs.writeFileSync(
  fakeWorker,
  `import fs from "node:fs";
import { parentPort } from "node:worker_threads";
parentPort.on("message", ({ id, text, sid, speed }) => {
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ text, sid, speed }) + "\\n");
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
  parentPort.postMessage({ id, samples, sampleRate: ${SAMPLE_RATE} }, [samples.buffer]);
});
parentPort.postMessage({ id: 0, ready: true });
`,
);
const fakeModels = path.join(scratch, "fake-piper");
fs.mkdirSync(path.join(fakeModels, "espeak-ng-data"), { recursive: true });
for (const file of [TTS_ONNX_FILE, "tokens.txt"])
  fs.writeFileSync(path.join(fakeModels, file), "");

const speech = new Speech(fakeModels, 60_000, pathToFileURL(fakeWorker));
try {
  assert.equal(speech.status(), "cold");
  const { wav, ms } = await speech.synthesize("hello there", new AbortController().signal);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(24), SAMPLE_RATE, "Header carries the worker sample rate");
  assert.equal(wav.readUInt16LE(22), 1, "Mono");
  assert.equal(wav.readUInt16LE(34), 16, "16-bit PCM");
  assert.equal(wav.readUInt32LE(40), 5 * 2, "Data chunk holds one 16-bit value per sample");
  assert.equal(wav.length, 44 + 5 * 2);
  assert.equal(wav.readInt16LE(46), Math.round(0.5 * 0x7fff), "Half scale sample");
  assert.equal(wav.readInt16LE(50), 0x7fff, "Full scale clamps to int16 max");
  assert.equal(wav.readInt16LE(52), -0x8000, "Negative full scale clamps to int16 min");
  assert.ok(ms >= 0);
  assert.equal(speech.status(), "ready");
  const logged = fs.readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(logged.length, 1);
  assert.equal(JSON.parse(logged[0]).text, "hello there");
} finally {
  await speech.close();
}

// An aborted request never reaches the worker.
fs.rmSync(calls, { force: true });
const cancelled = new Speech(fakeModels, 60_000, pathToFileURL(fakeWorker));
try {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(cancelled.synthesize("never spoken", controller.signal), /cancel/i);
  assert.equal(fs.existsSync(calls), false, "Worker was not called for an aborted signal");
  assert.equal(cancelled.status(), "cold", "No worker was started");
} finally {
  await cancelled.close();
}

// Without a model directory the engine reports missing and refuses.
const absent = new Speech(path.join(scratch, "nothing"));
assert.equal(absent.status(), "missing");
await assert.rejects(absent.synthesize("hi", new AbortController().signal), /not installed/i);
await absent.close();

// --- HTTP guards against a scratch server with no model installed
const listener = net.createServer().listen(0, "127.0.0.1");
await once(listener, "listening");
const port = (listener.address() as net.AddressInfo).port;
await new Promise((resolve) => listener.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const password = randomBytes(24).toString("base64url");
fs.mkdirSync(path.join(scratch, "server-tmp"));
const child = spawn(process.execPath, ["server/index.ts"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    AGENT_CONSOLE_DATA: path.join(scratch, "data"),
    AGENT_CONSOLE_RUN: path.join(scratch, "run"),
    AGENT_CONSOLE_MOCK: "1",
    AGENT_CONSOLE_AUTH: "password",
    AGENT_CONSOLE_PASSWORD: password,
    AGENT_CONSOLE_VOICE_MODELS: path.join(scratch, "no-models"),
    TMPDIR: path.join(scratch, "server-tmp"),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stderr.resume();
try {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Scratch server startup timed out.")), 20_000);
    child.once("exit", (code) => reject(new Error(`Scratch server exited: ${code}`)));
    let output = "";
    child.stdout.on("data", (chunk) => {
      output = (output + chunk.toString()).slice(-2048);
      if (output.includes("agent-console listening on")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  const login = await fetch(`${origin}/login`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${origin}/api/voice/speak`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const anonymous = await fetch(`${origin}/api/voice/speak`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ text: "hi" }),
  });
  assert.equal(anonymous.status, 401, "No cookie");
  assert.equal((await post({ text: "hi" }, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await post({ text: "   " })).status, 400, "Blank text");
  assert.equal((await post({ text: 42 })).status, 400, "Non-string text");
  assert.equal((await post({})).status, 400, "Missing text");
  assert.equal((await post({ text: "a".repeat(MAX_TTS_CHARS + 1) })).status, 413, "Oversize");
  assert.equal((await post({ text: "hello" })).status, 503, "No model: clear refusal");
} finally {
  child.removeAllListeners("exit");
  child.kill();
  await once(child, "exit");
}

// --- real model, only when installed
if (ttsInstalled()) {
  const real = new Speech();
  try {
    const { wav, ms } = await real.synthesize(
      "Welcome back.",
      new AbortController().signal,
    );
    console.log(`Real model: ${wav.length} bytes in ${ms} ms.`);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.toString("ascii", 8, 12), "WAVE");
    const seconds = wav.readUInt32LE(40) / 2 / wav.readUInt32LE(24);
    assert.ok(seconds > 0, "The sentence produces audio");
    fs.writeFileSync("/tmp/ac-tts-final.wav", wav);
    console.log(`Real model duration ${seconds.toFixed(2)} s.`);
  } finally {
    await real.close();
  }
} else console.log(`Skipping real-model check: speech model not installed at ${ttsDir()}.`);
fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
console.log("Voice output checks passed.");
