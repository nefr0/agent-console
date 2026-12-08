// Voice: hold-to-talk dictation (server-side speech-to-text) and read-aloud of reply summaries (browser speech synthesis).
import { icon } from "./render.js";
import { splitSentences, tldr } from "./voice-text.js";

// ---------- recording ----------
const MAX_SECONDS = 55;
const MIN_MS = 350;
const state = { stt: "missing", tts: "missing", autoRead: false, apiFetch: null };

function recorderMime() {
  const wanted = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  return wanted.find((type) => globalThis.MediaRecorder?.isTypeSupported?.(type)) || "";
}

function levelMeter(stream, onLevel) {
  const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!Ctx) return () => {};
  const audio = new Ctx();
  const analyser = audio.createAnalyser();
  analyser.fftSize = 256;
  audio.createMediaStreamSource(stream).connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  let frame = 0;
  const tick = () => {
    analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (const value of data) peak = Math.max(peak, Math.abs(value - 128));
    onLevel(Math.min(1, peak / 64));
    frame = requestAnimationFrame(tick);
  };
  tick();
  return () => {
    cancelAnimationFrame(frame);
    void audio.close();
  };
}

function makePill() {
  const pill = document.createElement("div");
  pill.className = "voice-pill";
  pill.setAttribute("role", "status");
  pill.hidden = true;
  const bars = document.createElement("span");
  bars.className = "voice-bars";
  for (let barIndex = 0; barIndex < 5; barIndex++) bars.append(document.createElement("i"));
  const label = document.createElement("span");
  label.className = "voice-label";
  pill.append(bars, label);
  document.body.append(pill);
  return { pill, label };
}

let sharedPill;
function showPill(message, mode, level = 0) {
  sharedPill ||= makePill();
  sharedPill.pill.hidden = !message;
  sharedPill.pill.dataset.mode = mode || "";
  sharedPill.pill.style.setProperty("--level", String(level));
  if (message) sharedPill.label.textContent = message;
}
let hideTimer;
function flashPill(message) {
  showPill(message, "error");
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => showPill(""), 3200);
}

// One push-to-talk session: start() asks for the microphone, finish() uploads, cancel() throws the audio away.
async function startSession(onLevel) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const mime = recorderMime();
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  recorder.ondataavailable = (event) => event.data.size && chunks.push(event.data);
  const stopMeter = levelMeter(stream, onLevel);
  const startedAt = Date.now();
  recorder.start();
  const release = () => {
    stopMeter();
    for (const track of stream.getTracks()) track.stop();
  };
  const ended = new Promise((resolve) => {
    recorder.onstop = resolve;
  });
  const stop = async () => {
    if (recorder.state !== "inactive") recorder.stop();
    await ended;
    release();
    return {
      blob: new Blob(chunks, { type: recorder.mimeType }),
      durationMs: Date.now() - startedAt,
    };
  };
  return { stop };
}

async function upload(apiFetch, blob) {
  const response = await apiFetch("/api/voice/transcribe", {
    method: "POST",
    headers: { "content-type": blob.type.split(";")[0] || "audio/webm" },
    body: blob,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Could not transcribe.");
  return String(body.text || "").trim();
}

// Upload a finished recording and hand the words to onText; every outcome ends in the pill.
async function deliverRecording(apiFetch, recording, onText) {
  const { blob, durationMs } = recording;
  if (durationMs < MIN_MS) return flashPill("Hold the mic and speak");
  showPill("Transcribing…", "busy");
  try {
    const text = await upload(apiFetch, blob);
    if (!text) flashPill("No speech heard");
    else if (onText(text) === false) flashPill("No matching option");
    else showPill("");
  } catch (error) {
    flashPill(error.message);
  }
}

// Has the pointer slid far enough off the button to cancel the recording?
function pointerOutside(button, event) {
  const box = button.getBoundingClientRect();
  return (
    event.clientX < box.left - 24 ||
    event.clientX > box.right + 24 ||
    event.clientY < box.top - 60 ||
    event.clientY > box.bottom + 24
  );
}

function wirePointer(button, talk, isRecording) {
  button.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    button.setPointerCapture?.(event.pointerId);
    void talk.begin();
  });
  button.addEventListener("pointermove", (event) => {
    if (!isRecording()) return button.classList.remove("cancelling");
    const away = pointerOutside(button, event);
    showPill(away ? "Release to cancel" : "Listening…", away ? "cancel" : "rec");
    button.classList.toggle("cancelling", away);
  });
  button.addEventListener("pointerup", (event) => void talk.end(pointerOutside(button, event)));
  button.addEventListener("pointercancel", () => void talk.end(true));
  button.addEventListener("contextmenu", (event) => event.preventDefault());
}

// Hold-to-talk on any element. onText(text) returns false when it could not use the words.
export function holdToTalk(button, { apiFetch, onText, canStart = () => true }) {
  let session = null;
  let starting = false;
  let timer;
  const end = async (cancel) => {
    clearTimeout(timer);
    const active = session;
    session = null;
    button.classList.remove("recording");
    if (!active) return;
    const recording = await active.stop();
    if (cancel) showPill("");
    else await deliverRecording(apiFetch, recording, onText);
  };
  const begin = async () => {
    if (session || starting || !canStart()) return;
    starting = true;
    try {
      session = await startSession((level) => session && showPill("Listening…", "rec", level));
      button.classList.add("recording");
      showPill("Listening…", "rec");
      timer = setTimeout(() => end(false), MAX_SECONDS * 1000);
    } catch {
      flashPill("Microphone blocked");
    }
    starting = false;
  };
  const talk = { begin, end };
  wirePointer(button, talk, () => !!session);
  return talk;
}

function micButton(label) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn icon ghost round voice-mic";
  button.title = `${label} (hold to talk)`;
  button.setAttribute("aria-label", label);
  button.append(icon("mic"));
  return button;
}

// Mic for question cards. Returns null when speech-to-text is unavailable.
export function questionMic(apiFetch, onText) {
  if (state.stt === "missing") return null;
  const button = micButton("Answer by voice");
  button.classList.add("sm");
  holdToTalk(button, { apiFetch, onText });
  return button;
}

function insertAtCaret(input, text) {
  input.focus();
  const before = input.value.slice(0, input.selectionStart ?? input.value.length);
  const spaced = before && !/\s$/.test(before) ? ` ${text}` : text;
  if (!document.execCommand?.("insertText", false, spaced)) input.value += spaced;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setupComposerMic({ apiFetch, input, send }) {
  const button = micButton("Dictate");
  button.id = "mic";
  send.before(button);
  const talk = holdToTalk(button, {
    apiFetch,
    canStart: () => !input.disabled,
    onText: (text) => insertAtCaret(input, text),
  });
  let altDown = false;
  document.addEventListener("keydown", (event) => {
    if (event.altKey && event.code === "Space" && !event.repeat && !altDown) {
      altDown = true;
      event.preventDefault();
      void talk.begin();
    }
  });
  document.addEventListener("keyup", (event) => {
    if (altDown && (event.code === "Space" || event.key === "Alt")) {
      altDown = false;
      void talk.end(false);
    }
  });
  return button;
}

// ---------- read aloud ----------
const speech = () => globalThis.speechSynthesis;

// Deep, slow, soothing delivery: low pitch, reduced rate, prefer a male English voice.
const DEEP_PITCH = 0.6;
const SLOW_RATE = 0.82;
const MALE_VOICE =
  /\b(male|daniel|david|alex|fred|george|james|mark|guy|ryan|thomas|arthur|google uk english male)\b/i;
const FEMALE_VOICE = /\b(female|samantha|zira|susan|karen|victoria|fiona|moira|tessa|hazel)\b/i;

export function pickDeepVoice(voices) {
  const english = voices.filter((voice) => /^en/i.test(voice.lang));
  const male = english.filter(
    (voice) => MALE_VOICE.test(voice.name) && !FEMALE_VOICE.test(voice.name),
  );
  return male.find((voice) => voice.localService) || male[0] || null;
}

function utterance(sentence) {
  const spoken = new SpeechSynthesisUtterance(sentence);
  spoken.pitch = DEEP_PITCH;
  spoken.rate = SLOW_RATE;
  const voice = pickDeepVoice(speech().getVoices?.() || []);
  if (voice) spoken.voice = voice;
  return spoken;
}

function speakBrowserSentences(sentences) {
  const synth = speech();
  if (!synth) return;
  synth.cancel();
  for (const sentence of sentences) synth.speak(utterance(sentence));
}

function speakBrowser(text) {
  speakBrowserSentences(splitSentences(tldr(text)));
}

// ---------- server-synthesized voice ----------
const MAX_CHUNK = 400;
const SILENT_WAV =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
const player = { audio: null, generation: 0, abort: null, active: false, release: null };

function chunkSentence(sentence) {
  const chunks = [];
  let rest = sentence.trim();
  while (rest.length > MAX_CHUNK) {
    const cut = rest.lastIndexOf(" ", MAX_CHUNK);
    const end = cut > 0 ? cut : MAX_CHUNK;
    chunks.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function playerAudio() {
  player.audio ||= new Audio();
  return player.audio;
}

function unlockAudio() {
  const audio = playerAudio();
  audio.src = SILENT_WAV;
  audio.play().catch(() => {});
}

async function fetchClip(chunk, signal) {
  const response = await state.apiFetch("/api/voice/speak", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: chunk }),
    signal,
  });
  if (!response.ok) throw new Error(`speak ${response.status}`);
  return URL.createObjectURL(await response.blob());
}

// Resolves true when the clip ended, false when stopped or failed to play.
function playClip(url) {
  const audio = playerAudio();
  return new Promise((resolve) => {
    const done = (ok) => {
      audio.onended = audio.onerror = null;
      player.release = null;
      resolve(ok);
    };
    player.release = () => done(false);
    audio.onended = () => done(true);
    audio.onerror = () => done(false);
    audio.src = url;
    audio.play().catch(() => done(false));
  });
}

function discardClip(pending) {
  pending?.then((url) => URL.revokeObjectURL(url)).catch(() => {});
}

async function speakRemote(chunks, generation, signal) {
  let pending = fetchClip(chunks[0], signal);
  for (let index = 0; index < chunks.length; index++) {
    let url;
    try {
      url = await pending;
    } catch {
      return generation === player.generation ? chunks.slice(index) : null;
    }
    if (generation !== player.generation) return void URL.revokeObjectURL(url);
    pending = index + 1 < chunks.length ? fetchClip(chunks[index + 1], signal) : null;
    const played = await playClip(url);
    URL.revokeObjectURL(url);
    if (generation !== player.generation) return void discardClip(pending);
    if (!played) {
      discardClip(pending);
      return chunks.slice(index);
    }
  }
  return null;
}

export function stopSpeaking() {
  player.generation++;
  player.abort?.abort();
  player.abort = null;
  player.active = false;
  player.audio?.pause();
  player.release?.();
  speech()?.cancel();
}

export function isSpeaking() {
  return player.active || Boolean(speech()?.speaking);
}

async function speakServer(sentences) {
  stopSpeaking();
  const generation = player.generation;
  const controller = new AbortController();
  player.abort = controller;
  player.active = true;
  const chunks = sentences.flatMap(chunkSentence);
  const leftover = chunks.length ? await speakRemote(chunks, generation, controller.signal) : null;
  if (generation !== player.generation) return;
  player.active = false;
  if (leftover) speakBrowserSentences(leftover);
}

export function speak(text) {
  if (state.tts === "missing") return speakBrowser(text);
  void speakServer(splitSentences(tldr(text)));
}

export function speakButton(getText) {
  if (!speech() && state.tts === "missing") return null;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn icon sm ghost";
  button.title = "Read summary aloud";
  button.setAttribute("aria-label", "Read summary aloud");
  button.append(icon("speaker"));
  button.onclick = () => {
    if (isSpeaking()) return stopSpeaking();
    unlockAudio();
    speak(getText());
  };
  return button;
}

// Called when a live reply finishes. Reads only if the user turned it on, from a visible tab.
export function autoRead(text) {
  if (state.autoRead && document.visibilityState === "visible" && text) speak(text);
}

function setupAutoReadToggle() {
  const box = document.getElementById("voice-autoread");
  if (!box) return;
  if (!speech() && state.tts === "missing") {
    return void box.closest("label, .fld")?.setAttribute("hidden", "");
  }
  state.autoRead = localStorage.getItem("ac_autoread") === "1";
  box.checked = state.autoRead;
  box.addEventListener("change", () => {
    state.autoRead = box.checked;
    localStorage.setItem("ac_autoread", box.checked ? "1" : "0");
    // A click is the user gesture browsers need before they allow playback later; play a silent unlock.
    if (!box.checked) return;
    unlockAudio();
    speech()?.speak(new SpeechSynthesisUtterance(" "));
  });
}

export async function setupVoice({ apiFetch, input, send }) {
  state.apiFetch = apiFetch;
  try {
    const status = await (await apiFetch("/api/voice/status")).json();
    state.stt = status.stt || "missing";
    state.tts = status.tts || "missing";
  } catch {
    state.stt = "missing";
    state.tts = "missing";
  }
  setupAutoReadToggle();
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) state.stt = "missing";
  if (state.stt === "missing") return state.stt;
  setupComposerMic({ apiFetch, input, send });
  return state.stt;
}

export const voiceStatus = () => state.stt;
