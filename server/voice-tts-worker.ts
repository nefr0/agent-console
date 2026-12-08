// Text-to-speech worker: owns the sherpa-onnx Piper VITS engine so synthesis never blocks the server event loop.
import { createRequire } from "node:module";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

type Job = { id: number; text: string; sid: number; speed: number };

const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
const dir: string = workerData.modelDir;
let engine: any;

function load() {
  engine ??= new sherpa.OfflineTts({
    model: {
      vits: {
        model: path.join(dir, "en_US-joe-medium.onnx"),
        tokens: path.join(dir, "tokens.txt"),
        dataDir: path.join(dir, "espeak-ng-data"),
        lengthScale: 1, // per-request speed is applied in generate()
      },
      numThreads: 2,
      provider: "cpu",
    },
    maxNumSentences: 1,
  });
  return engine;
}

parentPort!.on("message", ({ id: jobId, text, sid, speed }: Job) => {
  try {
    const audio = load().generate({ text, sid, speed });
    const samples = new Float32Array(audio.samples); // copy: the native buffer cannot be transferred
    parentPort!.postMessage({ id: jobId, samples, sampleRate: audio.sampleRate }, [samples.buffer]);
  } catch (error: any) {
    parentPort!.postMessage({ id: jobId, error: String(error?.message || error).slice(0, 200) });
  }
});
parentPort!.postMessage({ id: 0, ready: true });
