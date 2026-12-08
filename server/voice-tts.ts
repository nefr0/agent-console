// Local text-to-speech: a worker thread runs sherpa-onnx (Piper VITS) and the samples are packed into a WAV
// in memory. Text and audio are never written to disk or logged.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Worker } from "node:worker_threads";
import PQueue from "p-queue";
import { IDLE_UNLOAD_MS, modelDir as voiceModelDir } from "./voice.ts";

export type SpeechStatus = "ready" | "cold" | "missing";
export const TTS_MODEL_NAME = "vits-piper-en_US-joe-medium";
export const MAX_TTS_CHARS = 400;
export const TTS_TIMEOUT_MS = 60_000;
export const TTS_ONNX_FILE = "en_US-joe-medium.onnx";
const MODEL_FILES = [TTS_ONNX_FILE, "tokens.txt"];
const DEFAULT_SID = 0; // joe-medium is single-speaker
const DEFAULT_SPEED = 0.85;

export class SpeechBusyError extends Error {
  constructor() {
    super("Speech engine is busy.");
    this.name = "SpeechBusyError";
  }
}

export function ttsDir(env: NodeJS.ProcessEnv = process.env) {
  return path.join(path.dirname(voiceModelDir(env)), TTS_MODEL_NAME);
}

function sherpaInstalled() {
  try {
    createRequire(import.meta.url).resolve("sherpa-onnx-node");
    return true;
  } catch {
    return false;
  }
}

export function ttsInstalled(dir = ttsDir()) {
  const files = MODEL_FILES.every((file) => fs.existsSync(path.join(dir, file)));
  return files && fs.existsSync(path.join(dir, "espeak-ng-data")) && sherpaInstalled();
}

export function speechSettings(env: NodeJS.ProcessEnv = process.env) {
  const sid = Number.parseInt(env.AGENT_CONSOLE_TTS_VOICE ?? "", 10);
  const speed = Number.parseFloat(env.AGENT_CONSOLE_TTS_SPEED ?? "");
  return {
    sid: Number.isInteger(sid) && sid >= 0 ? sid : DEFAULT_SID,
    speed: Number.isFinite(speed) ? Math.min(1.5, Math.max(0.5, speed)) : DEFAULT_SPEED,
  };
}

// 16-bit PCM mono WAV.
export function encodeWav(samples: Float32Array, sampleRate: number): Buffer {
  const dataBytes = samples.length * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < samples.length; index++) {
    const clamped = Math.max(-1, Math.min(1, samples[index]));
    wav.writeInt16LE(Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff), 44 + index * 2);
  }
  return wav;
}

type Audio = { samples: Float32Array; sampleRate: number };
type Pending = { resolve: (audio: Audio) => void; reject: (error: Error) => void };

export class Speech {
  private worker?: Worker;
  private ready?: Promise<Worker>;
  private pending = new Map<number, Pending>();
  private queue = new PQueue({ concurrency: 1 });
  private nextId = 1;
  private idleTimer?: NodeJS.Timeout;

  private dir: string;
  private idleMs: number;
  private workerUrl: URL;

  constructor(
    dir = ttsDir(),
    idleMs = IDLE_UNLOAD_MS,
    workerUrl = new URL("./voice-tts-worker.ts", import.meta.url),
  ) {
    this.dir = dir;
    this.idleMs = idleMs;
    this.workerUrl = workerUrl;
  }

  status(): SpeechStatus {
    if (!ttsInstalled(this.dir)) return "missing";
    return this.worker ? "ready" : "cold";
  }

  private spawnWorker(): Promise<Worker> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(this.workerUrl, { workerData: { modelDir: this.dir } });
      worker.unref();
      worker.once("error", reject);
      worker.on("error", () => this.unload());
      worker.on("exit", () => this.unload(worker));
      worker.on("message", (msg) => this.onMessage(msg, worker, resolve));
    });
  }

  private onMessage(msg: any, worker: Worker, ready: (worker: Worker) => void) {
    if (msg.ready) {
      this.worker = worker;
      return ready(worker);
    }
    const job = this.pending.get(msg.id);
    this.pending.delete(msg.id);
    if (msg.error) job?.reject(new Error(msg.error));
    else job?.resolve({ samples: msg.samples, sampleRate: msg.sampleRate });
  }

  private unload(only?: Worker) {
    if (only && this.worker !== only) return;
    const worker = this.worker;
    this.worker = undefined;
    this.ready = undefined;
    for (const job of this.pending.values()) job.reject(new Error("Speech engine stopped."));
    this.pending.clear();
    void worker?.terminate();
  }

  private touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.unload(), this.idleMs);
    this.idleTimer.unref();
  }

  private async run(text: string, signal: AbortSignal): Promise<Audio | undefined> {
    if (signal.aborted) return undefined;
    this.ready ??= this.spawnWorker();
    const worker = await this.ready;
    if (signal.aborted) return undefined;
    const jobId = this.nextId++;
    const done = new Promise<Audio>((resolve, reject) =>
      this.pending.set(jobId, { resolve, reject }),
    );
    worker.postMessage({ id: jobId, text, ...speechSettings() });
    try {
      return await done;
    } finally {
      this.touch();
    }
  }

  // One synthesis at a time. A request that waits or runs longer than TTS_TIMEOUT_MS fails and the engine restarts.
  async synthesize(text: string, signal: AbortSignal): Promise<{ wav: Buffer; ms: number }> {
    if (this.status() === "missing") throw new Error("Voice output is not installed.");
    const started = Date.now();
    const audio = await this.queue
      .add(() => this.run(text, signal), { timeout: TTS_TIMEOUT_MS })
      .catch((error) => {
        if (error?.name === "TimeoutError") this.unload();
        throw error?.name === "TimeoutError" ? new SpeechBusyError() : error;
      });
    if (!audio) throw new Error("Speech request was cancelled.");
    return { wav: encodeWav(audio.samples, audio.sampleRate), ms: Date.now() - started };
  }

  async close() {
    clearTimeout(this.idleTimer);
    this.unload();
  }
}
