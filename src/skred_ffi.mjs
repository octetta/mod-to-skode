// JavaScript FFI Bridge for mod-to-skode
// Integrates Skred 0.85.0 WASM engine, fflate ZIP creation, Web Audio, and File APIs

import { zip } from "#vendor/fflate.mjs";
import { BitArray } from "./gleam.mjs";
import { createReplDom, toggleRepl, openRepl, closeRepl, appendReplOutput } from "./repl.mjs";

export { toggleRepl, openRepl, closeRepl, appendReplOutput };

export function getAppBaseUrl() {
  if (typeof window === "undefined") return "/";
  let path = window.location.pathname;
  if (/\.[a-zA-Z0-9]+$/.test(path)) {
    path = path.substring(0, path.lastIndexOf("/") + 1);
  } else if (!path.endsWith("/")) {
    path = path + "/";
  }
  return new URL(path, window.location.origin).href;
}

const win = typeof window !== "undefined" ? window : globalThis;

export function getSkredVersion() {
  if (typeof window !== "undefined" && window.__skredVersion && !window.__skredVersion.startsWith("__")) {
    return window.__skredVersion;
  }
  if (typeof __SKRED_VERSION__ !== "undefined") {
    return __SKRED_VERSION__;
  }
  return "latest";
}

let moduleReady = false;
let engineStarted = false;
let commandQueue = [];
let audioContext = null;
let capturedStdout = [];

// Standalone AudioWorklet state
let workletNode = null;
let workletAudioContext = null;
let workletReady = false;
let useWorklet = false;
let workletVersion = null;
let workletInitAttempted = false;
let workletFailed = false;
let workletInitPromise = null;
let loadedZipData = null;
let loadedInitialStep = 0;

// Control Plane Event Subscriptions
let currentEventSubscription = null;
let eventPumpStarted = false;
let wasmEventsBuffer = null;
const EVENT_SIZE = 72;
const MAX_EVENTS_BATCH = 64;

// Playback Tracking & Audition State
let playbackStepCallback = null;
let playbackEndedCallback = null;
let activeSongTotalSteps = 0;
let activeSongNumChannels = 4;
let isPlaybackActive = false;
let isPlaybackPaused = false;
let lastReportedStep = -1;
let currentPreviewAudio = null;
let currentMasterVolume = -6;

// ---------------------------------------------------------------------------
// 1. Skred AudioWorklet Engine & Main-Thread Fallback Initialization
// ---------------------------------------------------------------------------

export async function initWorkletEngine() {
  if (workletInitPromise) return workletInitPromise;
  workletInitAttempted = true;

  workletInitPromise = (async () => {
    if (typeof window === "undefined" || !window.AudioContext || !window.AudioWorkletNode) {
      console.log("[mod-to-skode] AudioWorklet not supported in this browser; will use main-thread fallback.");
      return false;
    }

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      workletAudioContext = new AudioCtx({ latencyHint: "interactive" });

      const v = getSkredVersion();
      const processorUrl = new URL(`vendor/skred/skred_worklet_processor.js?v=${v}`, getAppBaseUrl()).href;
      const wasmUrl = new URL(`vendor/skred/skred_worklet_engine.wasm?v=${v}`, getAppBaseUrl()).href;

      console.log("[mod-to-skode] Loading AudioWorklet module:", processorUrl);
      await workletAudioContext.audioWorklet.addModule(processorUrl);

      console.log("[mod-to-skode] Fetching worklet WASM binary:", wasmUrl);
      const wasmResp = await fetch(wasmUrl);
      if (!wasmResp.ok) throw new Error(`HTTP ${wasmResp.status} fetching worklet wasm`);
      const wasmBinary = await wasmResp.arrayBuffer();

      workletNode = new AudioWorkletNode(workletAudioContext, "skred-worklet-processor", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          wasmBinary: wasmBinary.slice ? wasmBinary.slice(0) : wasmBinary,
          sampleRate: workletAudioContext.sampleRate,
        },
      });

      // Robust fallback for browsers that drop or do not clone ArrayBuffers in processorOptions (e.g. Firefox, iOS Safari)
      workletNode.port.postMessage({
        type: "init",
        wasmBinary: wasmBinary.slice ? wasmBinary.slice(0) : wasmBinary,
        sampleRate: workletAudioContext.sampleRate,
      });

      workletNode.port.onmessage = (event) => {
        const data = event.data;
        if (!data) return;
        if (data.type === "ready") {
          console.log(`[mod-to-skode] AudioWorklet Skred engine ready (v${data.version}, ${data.sampleRate}Hz)`);
          workletReady = true;
          useWorklet = true;
          workletVersion = data.version && !data.version.startsWith("unknown") ? data.version : getSkredVersion();
          sendWorkletCommand("stop;");
          sendWorkletCommand("Y-1");
          sendWorkletCommand("V" + currentMasterVolume);
          sendWorkletCommand("[play]: ?ce! /cer 1 Z0 Z! (0 1 2 3 4 127) Z>;");
          sendWorkletCommand("[pause]: Z2 O;");
          sendWorkletCommand("[resume]: Z3;");
        } else if (data.type === "events") {
          processBatchEvents(data.events);
        } else if (data.type === "log_lines" && Array.isArray(data.lines)) {
          for (const entry of data.lines) {
            if (!entry || !entry.text) continue;
            const kind = entry.cls === 2 ? "err" : "out";
            appendReplOutput(kind, entry.text);
          }
        } else if (data.type === "log") {
          if (data.text) {
            appendReplOutput("out", data.text);
          }
        } else if (data.type === "error") {
          console.error("[mod-to-skode] AudioWorklet processor error:", data.error);
          appendReplOutput("err", data.error);
          // Do not kill the worklet node on minor command errors so the REPL remains responsive!
          // Only fall back to main thread if the worklet context actually died or failed to initialize
          if (!workletReady) {
            useWorklet = false;
            workletReady = false;
            workletFailed = true;
            ensureEngineRunning();
            if (isPlaybackActive && loadedZipData) {
              const M = getWasmModule();
              if (M && M.FS) {
                try { M.FS.writeFile("/song.zip", loadedZipData); } catch (e) {}
                executeSkredCommand("[/song.zip] %z; y0 yc1; V" + currentMasterVolume + "; play;");
                if (loadedInitialStep > 0) seekToStep(loadedInitialStep, activeSongNumChannels);
              }
            }
          }
        }
      };

      workletNode.connect(workletAudioContext.destination);
      useWorklet = true;
      return true;
    } catch (err) {
      console.warn("[mod-to-skode] AudioWorklet init failed, falling back to ScriptProcessor/miniaudio:", err);
      useWorklet = false;
      workletReady = false;
      workletFailed = true;
      return false;
    }
  })();

  return workletInitPromise;
}

function sendWorkletCommand(cmd) {
  if (workletNode && workletNode.port) {
    workletNode.port.postMessage({ type: "cmd", text: cmd });
  }
}

function setupStdoutHook(M) {
  if (!M) return;
  const originalPrint = M.print || console.log;
  const originalPrintErr = M.printErr || console.error;

  M.print = function (...args) {
    const line = args.join(" ");
    capturedStdout.push(line);
    originalPrint.apply(console, args);
  };

  M.printErr = function (...args) {
    const line = args.join(" ");
    capturedStdout.push("[ERR] " + line);
    originalPrintErr.apply(console, args);
  };
}

function getWasmModule() {
  if (win.Module && (typeof win.Module.ccall === "function" || typeof win.Module._skred_start === "function")) {
    return win.Module;
  }
  return null;
}

export function getEngineVersion() {
  if (useWorklet && workletReady && workletVersion && !workletVersion.startsWith("unknown")) {
    return workletVersion;
  }
  const M = getWasmModule();
  if (M) {
    if (typeof M.ccall === "function") {
      try {
        const v = M.ccall("skred_version", "string", [], []);
        if (v) return v;
      } catch (e) {}
    }
    if (typeof M._skred_version === "function" && typeof M.UTF8ToString === "function") {
      try {
        const ptr = M._skred_version();
        if (ptr) return M.UTF8ToString(ptr);
      } catch (e) {}
    }
  }
  if (workletVersion && !workletVersion.startsWith("unknown")) {
    return workletVersion;
  }
  return getSkredVersion();
}

export function initEngine(callback) {
  if (moduleReady || (useWorklet && workletReady)) {
    if (callback) callback(true, getEngineVersion());
    return;
  }

  // Pre-initialize worklet asynchronously in background
  if (!workletInitAttempted) {
    initWorkletEngine().then((success) => {
      if (success) {
        console.log("[mod-to-skode] AudioWorklet engine initialized successfully!");
        if (callback && !moduleReady) {
          moduleReady = true;
          callback(true, getEngineVersion());
        }
      }
    }).catch((err) => {
      console.warn("[mod-to-skode] AudioWorklet init error, using fallback:", err);
    });
  }

  win.Module = win.Module || {};
  win.Module.locateFile = function (path) {
    const v = getSkredVersion();
    if (typeof window !== "undefined") {
      return new URL(`vendor/skred/${path}?v=${v}`, getAppBaseUrl()).href;
    }
    return `/vendor/skred/${path}?v=${v}`;
  };

  createReplDom();

  const prevPrint = win.Module.print;
  win.Module.print = function (...args) {
    if (prevPrint) prevPrint.apply(win.Module, args);
    const line = args.join(" ");
    appendReplOutput("out", line);
    console.log("[skred]", line);
  };

  const prevPrintErr = win.Module.printErr;
  win.Module.printErr = function (...args) {
    if (prevPrintErr) prevPrintErr.apply(win.Module, args);
    const line = args.join(" ");
    appendReplOutput("err", line);
    console.warn("[skred]", line);
  };

  let initializedDone = false;
  const finishInit = () => {
    if (initializedDone) return;
    initializedDone = true;
    console.log("[mod-to-skode] Skred WASM runtime initialized.");
    moduleReady = true;

    if (callback) callback(true, getEngineVersion());
  };

  const prevInit = win.Module.onRuntimeInitialized;
  win.Module.onRuntimeInitialized = function () {
    if (prevInit) prevInit();
    finishInit();
  };

  if (
    win.Module.calledRun ||
    (win.Module.HEAPU32 && typeof win.Module.ccall === "function") ||
    typeof win.Module._skred_start === "function"
  ) {
    finishInit();
  }
}

function ensureAudioContext() {
  if (typeof navigator !== "undefined" && "audioSession" in navigator) {
    try { navigator.audioSession.type = "playback"; } catch (e) {}
  }
  if (workletAudioContext && (workletAudioContext.state === "suspended" || workletAudioContext.state === "interrupted")) {
    workletAudioContext.resume().catch(() => {});
    try {
      const buf = workletAudioContext.createBuffer(1, 1, workletAudioContext.sampleRate);
      const src = workletAudioContext.createBufferSource();
      src.buffer = buf;
      src.connect(workletAudioContext.destination);
      src.start(0);
    } catch (e) {}
  }
  const M = win.Module;
  if (M && M.audioContext && (M.audioContext.state === "suspended" || M.audioContext.state === "interrupted")) {
    M.audioContext.resume().catch(() => {});
  }
  if (win.AL && win.AL.currentCtx && win.AL.currentCtx.audioCtx && (win.AL.currentCtx.audioCtx.state === "suspended" || win.AL.currentCtx.audioCtx.state === "interrupted")) {
    win.AL.currentCtx.audioCtx.resume().catch(() => {});
  }
  if (win.miniaudio) {
    if (typeof win.miniaudio.unlock === "function") {
      try { win.miniaudio.unlock(); } catch (e) {}
    }
    if (Array.isArray(win.miniaudio.devices)) {
      for (const dev of win.miniaudio.devices) {
        if (dev && dev.webaudio && (dev.webaudio.state === "suspended" || dev.webaudio.state === "interrupted")) {
          dev.webaudio.resume().catch(() => {});
        }
      }
    }
  }
}

export function ensureEngineRunning() {
  ensureAudioContext();
  if (useWorklet && workletNode) {
    return true;
  }
  if (workletInitPromise && !workletReady && !workletFailed) {
    // AudioWorklet is currently initializing asynchronously; do not launch main-thread fallback yet
    return false;
  }
  const M = getWasmModule();
  if (!M) return false;
  if (typeof M._skred_audio_running === "function" && M._skred_audio_running()) {
    engineStarted = true;
    flushCommandQueue();
    return true;
  }
  try {
    if (win.Module && win.Module.FS) {
      try { win.Module.FS.mkdir("/waves"); } catch (e) {}
      try { win.Module.FS.mkdir("waves"); } catch (e) {}
      try { win.Module.FS.mkdir("/samples"); } catch (e) {}
      try { win.Module.FS.mkdir("samples"); } catch (e) {}
    }
    if (typeof M._skred_enumerate_devices === "function") {
      M._skred_enumerate_devices(0);
    }
    if (typeof M._skred_audio_select === "function") {
      M._skred_audio_select(0, 0);
      M._skred_audio_select(1, -2);
    }
    if (typeof M._skred_start === "function") {
      const res = M._skred_start(128, 256, -1);
      console.log("[mod-to-skode] _skred_start returned:", res);
      engineStarted = (res === 0);
    }
    if (typeof M._skred_logger === "function") {
      M._skred_logger(1);
    }
    executeSkredCommand("stop");
    executeSkredCommand("%zu");
    executeSkredCommand("Y-1");
    executeSkredCommand("S-1");
    executeSkredCommand("V" + currentMasterVolume);
    startWasmEventPump(M);
    flushCommandQueue();
    return engineStarted;
  } catch (e) {
    console.warn("[mod-to-skode] ensureEngineRunning warning:", e);
  }
  return false;
}

function unlockAudio() {
  ensureAudioContext();
  ensureEngineRunning();
}

if (typeof win.addEventListener === "function") {
  win.addEventListener("pointerdown", unlockAudio, { passive: true });
  win.addEventListener("pointerup", unlockAudio, { passive: true });
  win.addEventListener("touchstart", unlockAudio, { passive: true });
  win.addEventListener("touchend", unlockAudio, { passive: true });
  win.addEventListener("keydown", unlockAudio, { passive: true });
  win.addEventListener("click", unlockAudio, { passive: true });
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      ensureAudioContext();
    }
  });
}

let pendingUiStep = -1;
let rafScheduled = false;

function scheduleUiStepUpdate(step) {
  pendingUiStep = step;
  if (!rafScheduled) {
    rafScheduled = true;
    const schedule = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (cb) => setTimeout(cb, 16);
    schedule(() => {
      rafScheduled = false;
      if (playbackStepCallback && pendingUiStep >= 0 && isPlaybackActive) {
        playbackStepCallback(pendingUiStep, activeSongTotalSteps);
      }
    });
  }
}

function processBatchEvents(events) {
  if (!events || events.length === 0) return;
  for (let i = 0; i < events.length; i++) {
    const { t, p, s, id } = events[i];

    // Real-time Step Tracking: event type 9 (SKRED_CONTROL_EVENT_PATTERN_STEP) on pattern 0
    if (isPlaybackActive && t === 9 && p === 0) {
      if (s !== lastReportedStep && s >= 0) {
        // Check if pattern wrapped back to 0 after reaching the end of the song
        if (
          lastReportedStep >= activeSongTotalSteps - 2 &&
          s === 0 &&
          activeSongTotalSteps > 2
        ) {
          stopPlayback();
          if (playbackEndedCallback) {
            playbackEndedCallback();
          }
          return;
        }
        lastReportedStep = s;
        scheduleUiStepUpdate(s);
      }
    }

    // Song Completion: explicit end-of-song marker event 4 (SKRED_CONTROL_EVENT_USER with id 127)
    if (isPlaybackActive && t === 4 && id === 127) {
      stopPlayback();
      if (playbackEndedCallback) {
        playbackEndedCallback();
      }
      return;
    }
  }

  if (currentEventSubscription) {
    try {
      currentEventSubscription(events);
    } catch (err) {
      console.error("[mod-to-skode] Error in event subscription handler:", err);
    }
  }
}

function startWasmEventPump(M) {
  if (!M || typeof M._skred_control_event_poll !== "function") return;
  if (!wasmEventsBuffer && typeof M._malloc === "function") {
    wasmEventsBuffer = M._malloc(MAX_EVENTS_BATCH * EVENT_SIZE);
  }
  if (eventPumpStarted) return;
  eventPumpStarted = true;

  function pump() {
    if (
      M &&
      typeof M._skred_control_event_poll === "function" &&
      wasmEventsBuffer &&
      M.HEAPU8
    ) {
      try {
        const count = M._skred_control_event_poll(wasmEventsBuffer, MAX_EVENTS_BATCH);
        if (count > 0) {
          const events = [];
          const view = new DataView(M.HEAPU8.buffer, wasmEventsBuffer, count * EVENT_SIZE);
          for (let i = 0; i < count; i++) {
            const base = i * EVENT_SIZE;
            const t = view.getUint32(base + 0, true);
            const opcode = view.getUint32(base + 4, true);
            const sample = Number(view.getBigUint64(base + 8, true));
            const seq = Number(view.getBigUint64(base + 16, true));
            const v = view.getInt32(base + 24, true);
            const p = view.getInt32(base + 28, true);
            const s = view.getInt32(base + 32, true);
            const tag = view.getInt32(base + 36, true);
            const id = view.getInt32(base + 40, true);
            const value_count = view.getUint32(base + 44, true);
            const vals = [
              view.getFloat64(base + 48, true),
              view.getFloat64(base + 56, true),
              view.getFloat64(base + 64, true),
            ];
            events.push({ t, opcode, sample, seq, v, p, s, tag, id, value_count, vals });
          }
          processBatchEvents(events);
        }
      } catch (err) {
        console.error("[mod-to-skode] Event pump error:", err);
      }
    }
    requestAnimationFrame(pump);
  }
  requestAnimationFrame(pump);
}

function flushCommandQueue() {
  const M = getWasmModule();
  if (!M) return;
  while (commandQueue.length > 0) {
    const cmd = commandQueue.shift();
    try {
      executeSkredCommand(cmd);
    } catch (e) {
      console.error("[mod-to-skode] Error executing queued command:", cmd, e);
    }
  }
}

export function executeSkredCommand(cmd) {
  if (useWorklet && workletNode) {
    ensureAudioContext();
    workletNode.port.postMessage({ type: "cmd", text: cmd });
    return 0;
  }

  const M = getWasmModule();
  if (!M) {
    commandQueue.push(cmd);
    return 0;
  }

  ensureAudioContext();
  if (typeof M._skred_logger === "function") {
    try { M._skred_logger(1); } catch (e) {}
  }

  let res = 0;
  if (typeof M.ccall === "function") {
    try {
      res = M.ccall("skred_command", "number", ["string"], [cmd]);
    } catch (err) {
      console.warn("[mod-to-skode] Error executing skred command:", err);
      return -1;
    }
  } else if (typeof M._skred_command === "function" && typeof M.allocateUTF8 === "function") {
    try {
      const ptr = M.allocateUTF8(cmd);
      res = M._skred_command(ptr);
      if (typeof M._free === "function") M._free(ptr);
    } catch (err) {
      console.warn("[mod-to-skode] Error executing skred command ptr:", err);
      return -1;
    }
  }

  if (typeof M._skred_log === "function" && typeof M.UTF8ToString === "function") {
    try {
      const logPtr = M._skred_log();
      if (logPtr) {
        const text = M.UTF8ToString(logPtr);
        if (text && text.trim().length > 0) {
          appendReplOutput("out", text.trim());
        }
      }
    } catch (e) {}
  }

  return res;
}

export function sendCommand(cmd) {
  executeSkredCommand(cmd);
}

export function subscribeEvents(callback) {
  currentEventSubscription = callback;
  return () => {
    if (currentEventSubscription === callback) {
      currentEventSubscription = null;
    }
  };
}

// ---------------------------------------------------------------------------
// 2. Audio & File Conversions (WAV Header, ZIP, VFS)
// ---------------------------------------------------------------------------

export function formatFloat(val, decimals) {
  return Number(val).toFixed(decimals);
}

export function pcm8ToWav(rawBitArray) {
  const rawU8 = rawBitArray.rawBuffer || rawBitArray.buffer || new Uint8Array(rawBitArray);
  const numSamples = rawU8.length;
  const dataSize = numSamples * 2;
  const fileSize = 36 + dataSize;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // RIFF Chunk Descriptor
  view.setUint32(0, 0x52494646, false); // "RIFF"
  view.setUint32(4, fileSize, true);    // ChunkSize
  view.setUint32(8, 0x57415645, false); // "WAVE"

  // "fmt " Subchunk
  view.setUint32(12, 0x666d7420, false); // "fmt "
  view.setUint32(16, 16, true);          // Subchunk1Size (16 for PCM)
  view.setUint16(20, 1, true);           // AudioFormat (1 = PCM)
  view.setUint16(22, 1, true);           // NumChannels (1 = Mono)
  view.setUint32(24, 16574, true);       // SampleRate (16574 Hz)
  view.setUint32(28, 33148, true);       // ByteRate (16574 * 2)
  view.setUint16(32, 2, true);           // BlockAlign (2 bytes)
  view.setUint16(34, 16, true);          // BitsPerSample (16 bits)

  // "data" Subchunk
  view.setUint32(36, 0x64617461, false); // "data"
  view.setUint32(40, dataSize, true);    // Subchunk2Size

  const outU8 = new Uint8Array(buffer, 44);
  for (let i = 0; i < numSamples; i++) {
    outU8[i * 2] = 0;
    outU8[i * 2 + 1] = rawU8[i];
  }

  return new BitArray(new Uint8Array(buffer));
}

export function pcm8ToWavWithCues(rawBitArray, loopStart = 0, loopEnd = 0, hasLoop = false, cueOffsetsList = null) {
  const rawU8 = rawBitArray.rawBuffer || rawBitArray.buffer || new Uint8Array(rawBitArray);
  const numSamples = rawU8.length;
  const dataSize = numSamples * 2;

  let cues = [];
  if (cueOffsetsList) {
    if (typeof cueOffsetsList.toArray === "function") {
      cues = cueOffsetsList.toArray();
    } else if (Array.isArray(cueOffsetsList)) {
      cues = cueOffsetsList;
    }
  }

  const smplSize = hasLoop ? 68 : 0;
  const cueSize = cues.length > 0 ? (12 + cues.length * 24) : 0;
  const totalFileSize = 36 + dataSize + smplSize + cueSize;
  const totalBufferSize = 44 + dataSize + smplSize + cueSize;

  const buffer = new ArrayBuffer(totalBufferSize);
  const view = new DataView(buffer);

  // RIFF Header
  view.setUint32(0, 0x52494646, false); // "RIFF"
  view.setUint32(4, totalFileSize, true); // ChunkSize
  view.setUint32(8, 0x57415645, false); // "WAVE"

  // "fmt " Chunk
  view.setUint32(12, 0x666d7420, false); // "fmt "
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, 16574, true); // 16574 Hz
  view.setUint32(28, 33148, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);

  // "data" Chunk
  view.setUint32(36, 0x64617461, false); // "data"
  view.setUint32(40, dataSize, true);

  const outU8 = new Uint8Array(buffer, 44, dataSize);
  for (let i = 0; i < numSamples; i++) {
    outU8[i * 2] = 0;
    outU8[i * 2 + 1] = rawU8[i];
  }

  let offset = 44 + dataSize;

  // Optional "smpl" Chunk
  if (hasLoop) {
    view.setUint32(offset, 0x736d706c, false); // "smpl"
    view.setUint32(offset + 4, 60, true);      // ChunkSize (36 + 24)
    view.setUint32(offset + 8, 0, true);       // Manufacturer
    view.setUint32(offset + 12, 0, true);      // Product
    view.setUint32(offset + 16, Math.round(1000000000 / 16574), true); // Sample Period (ns)
    view.setUint32(offset + 20, 60, true);      // Unity Note (C4 / 60)
    view.setUint32(offset + 24, 0, true);       // Pitch Fraction
    view.setUint32(offset + 28, 0, true);       // SMPTE Format
    view.setUint32(offset + 32, 0, true);       // SMPTE Offset
    view.setUint32(offset + 36, 1, true);       // Num Sample Loops = 1
    view.setUint32(offset + 40, 0, true);       // Sampler Data
    // Loop 0
    view.setUint32(offset + 44, 0, true);       // Cue Point ID
    view.setUint32(offset + 48, 0, true);       // Type: 0 = Forward loop
    view.setUint32(offset + 52, loopStart, true); // Start sample
    view.setUint32(offset + 56, Math.max(loopStart, loopEnd - 1), true); // End sample
    view.setUint32(offset + 60, 0, true);       // Fraction
    view.setUint32(offset + 64, 0, true);       // Play Count (0 = infinite)
    offset += 68;
  }

  // Optional "cue " Chunk
  if (cues.length > 0) {
    view.setUint32(offset, 0x63756520, false); // "cue "
    view.setUint32(offset + 4, 4 + cues.length * 24, true); // ChunkSize
    view.setUint32(offset + 8, cues.length, true); // Num Cues
    for (let c = 0; c < cues.length; c++) {
      const cueOffset = Number(cues[c]);
      const cueBase = offset + 12 + c * 24;
      view.setUint32(cueBase + 0, c + 1, true); // ID
      view.setUint32(cueBase + 4, cueOffset, true); // Position
      view.setUint32(cueBase + 8, 0x64617461, false); // "data"
      view.setUint32(cueBase + 12, 0, true); // Chunk Start
      view.setUint32(cueBase + 16, 0, true); // Block Start
      view.setUint32(cueBase + 20, cueOffset, true); // Sample Offset
    }
    offset += 12 + cues.length * 24;
  }

  return new BitArray(new Uint8Array(buffer));
}

export function sliceBitArray(bitArr, start, length) {
  const u8 = bitArr.rawBuffer || bitArr.buffer || new Uint8Array(bitArr);
  const sliced = u8.subarray(start, start + length);
  return new BitArray(sliced);
}

export function createZipArchive(skodeText, samplesList, callback) {
  const enc = new TextEncoder();
  const zipEntries = {
    "main.sk": enc.encode(skodeText),
  };

  for (const item of samplesList) {
    const name = item[0];
    const bitArr = item[1];
    const u8 = bitArr.rawBuffer || bitArr.buffer || new Uint8Array(bitArr);
    zipEntries[name] = u8;
  }

  zip(zipEntries, (err, data) => {
    if (err) {
      console.error("[mod-to-skode] Zip generation failed:", err);
      callback(null, null);
    } else {
      const blob = new Blob([data], { type: "application/zip" });
      callback(blob, data);
    }
  });
}

export function downloadBlob(blob, filename) {
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 1000);
}

export function downloadZip(skodeText, samplesList, filename) {
  createZipArchive(skodeText, samplesList, (blob) => {
    if (blob) {
      downloadBlob(blob, filename);
    }
  });
}

export function registerPlaybackListener(onStep, onEnd) {
  playbackStepCallback = onStep;
  playbackEndedCallback = onEnd;
}

export function loadAndPlaySkode(mainSkText, samplesList, totalSteps, startStep = 0, numChannels = 4) {
  const initialStep = typeof startStep === "number" ? Math.max(0, Math.floor(startStep)) : 0;
  activeSongTotalSteps = typeof totalSteps === "number" ? totalSteps : 0;
  activeSongNumChannels = typeof numChannels === "number" && numChannels > 0 ? numChannels : 4;
  isPlaybackActive = true;
  isPlaybackPaused = false;
  lastReportedStep = initialStep > 0 ? initialStep : -1;
  loadedInitialStep = initialStep;

  if (currentPreviewAudio) {
    try {
      currentPreviewAudio.pause();
      currentPreviewAudio.currentTime = 0;
    } catch (e) {}
    currentPreviewAudio = null;
  }

  ensureAudioContext();

  // 1. Immediately silence previous playback smoothly: mute master volume first to prevent click/pop
  executeSkredCommand("V-100; stop; Y-1; %zu;");

  createZipArchive(mainSkText, samplesList, (_blob, zipData) => {
    if (!zipData) {
      console.error("[mod-to-skode] Failed to build zip for playback.");
      return;
    }
    loadedZipData = zipData;

    try {
      ensureAudioContext();

      const chans = [];
      for (let c = 0; c < activeSongNumChannels; c++) chans.push(c);
      chans.push(127);
      const playMacro = `[play]: ?ce! /cer 1 Z0 Z! (${chans.join(" ")}) Z>;`;

      if (useWorklet && workletNode) {
        console.log("[mod-to-skode] Sending song.zip to AudioWorklet (%z)...");
        sendWorkletCommand(playMacro);
        const followUpCmd = "[/song.zip] %z; y0 yc1; play; V" + currentMasterVolume + ";";
        workletNode.port.postMessage({
          type: "file",
          path: "/song.zip",
          data: zipData,
          cmd: followUpCmd,
        });
        if (initialStep > 0) {
          seekToStep(initialStep, numChannels);
        }
        return;
      }

      // Main-thread fallback
      ensureEngineRunning();
      const M = getWasmModule();
      if (!M || !M.FS) {
        console.warn("[mod-to-skode] WASM FS not ready for playback.");
        return;
      }

      try { M.FS.writeFile("/song.zip", zipData); } catch (e) {}
      try { M.FS.writeFile("song.zip", zipData); } catch (e) {}

      // Clean engine state right before mounting new zip
      executeSkredCommand("V-100; stop; Y-1; %zu;");
      executeSkredCommand(playMacro);

      // Mount zip via Skode VFS (%z) and trigger playback with control events enabled for pattern 0
      console.log("[mod-to-skode] Mounting song.zip (%z)...");
      let rZip = executeSkredCommand("[/song.zip] %z;");
      if (rZip !== 0) {
        rZip = executeSkredCommand("%z [song.zip];");
      }
      const rYc = executeSkredCommand("y0 yc1;");
      const rPlay = executeSkredCommand("play");
      const rVol = executeSkredCommand(`V${currentMasterVolume}`);
      if (initialStep > 0) {
        seekToStep(initialStep, numChannels);
      }
      console.log("[mod-to-skode] Playback triggered:", { rZip, rYc, rVol, rPlay, initialStep });
    } catch (err) {
      console.error("[mod-to-skode] Error during loadAndPlaySkode:", err);
    }
  });
}

export function seekToStep(step, numChannels) {
  const s = Math.max(0, Math.floor(step));
  lastReportedStep = s;
  const n = typeof numChannels === "number" && numChannels > 0 ? numChannels : activeSongNumChannels;
  let cmds = [];
  for (let c = 0; c <= n; c++) {
    cmds.push(`y${c} zg ${s};`);
  }
  cmds.push(`y127 zg ${s};`);
  executeSkredCommand(cmds.join(" "));
  if (playbackStepCallback && activeSongTotalSteps > 0) {
    playbackStepCallback(s, activeSongTotalSteps);
  }
}

export function pausePlayback() {
  if (!isPlaybackActive) return;
  isPlaybackPaused = true;
  executeSkredCommand("pause;");
}

export function resumePlayback() {
  if (!isPlaybackActive) return;
  isPlaybackPaused = false;
  ensureAudioContext();
  executeSkredCommand("resume;");
}

export function stopPlayback() {
  isPlaybackActive = false;
  isPlaybackPaused = false;
  lastReportedStep = -1;
  ensureAudioContext();
  executeSkredCommand("V-100; stop; Y-1; %zu; V" + currentMasterVolume + ";");
}

export function previewSample(rawBitArray) {
  if (isPlaybackActive && !isPlaybackPaused) {
    console.warn("[mod-to-skode] Cannot preview sample while song is actively playing.");
    return;
  }
  if (currentPreviewAudio) {
    try {
      currentPreviewAudio.pause();
      currentPreviewAudio.currentTime = 0;
    } catch (e) {}
    currentPreviewAudio = null;
  }
  try {
    const u8 = rawBitArray.rawBuffer || rawBitArray.buffer || new Uint8Array(rawBitArray);
    const blob = new Blob([u8], { type: "audio/wav" });
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    currentPreviewAudio = audio;
    audio.play().catch((err) => {
      console.warn("[mod-to-skode] Sample preview play error:", err);
    });
    audio.onended = () => {
      URL.revokeObjectURL(url);
      if (currentPreviewAudio === audio) {
        currentPreviewAudio = null;
      }
    };
  } catch (err) {
    console.error("[mod-to-skode] previewSample failed:", err);
  }
}

export function panicEngine() {
  executeSkredCommand("stop");
  executeSkredCommand("%zu");
  executeSkredCommand("Y-1");
  executeSkredCommand("S-1");
}

export function setMasterVolume(dB) {
  const v = typeof dB === "number" ? Math.round(dB) : -6;
  currentMasterVolume = v;
  executeSkredCommand(`V${v}`);
}

// ---------------------------------------------------------------------------
// 3. Test Helper (Node.js file reader)
// ---------------------------------------------------------------------------

export function readTestFile(filePath) {
  try {
    const fs = win.require ? win.require("node:fs") : null;
    if (fs) {
      const buf = fs.readFileSync(filePath);
      return new BitArray(new Uint8Array(buf));
    }
  } catch (e) {}
  return new BitArray(new Uint8Array(0));
}

// ---------------------------------------------------------------------------
// 4. Drag and Drop & File Upload Listener
// ---------------------------------------------------------------------------

export function registerFileDrop(callback) {
  if (typeof window === "undefined") return;

  function handleFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      const buffer = e.target.result;
      const bitArr = new BitArray(new Uint8Array(buffer));
      callback(file.name, bitArr);
    };
    reader.readAsArrayBuffer(file);
  }

  window.addEventListener("dragover", (e) => {
    e.preventDefault();
    const zone = document.getElementById("drop-zone");
    if (zone) zone.classList.add("drag-over");
  });

  window.addEventListener("dragleave", (e) => {
    if (e.target === document.body || e.clientX <= 0 || e.clientY <= 0) {
      const zone = document.getElementById("drop-zone");
      if (zone) zone.classList.remove("drag-over");
    }
  });

  window.addEventListener("drop", (e) => {
    e.preventDefault();
    const zone = document.getElementById("drop-zone");
    if (zone) zone.classList.remove("drag-over");
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFile(e.dataTransfer.files[0]);
    }
  });

  document.addEventListener("change", (e) => {
    if (e.target && e.target.id === "file-input" && e.target.files && e.target.files[0]) {
      handleFile(e.target.files[0]);
    }
  });
}

export function loadUrlMod(url, filename, callback) {
  const targetUrl =
    typeof window !== "undefined"
      ? new URL(url, getAppBaseUrl()).href
      : url;
  fetch(targetUrl)
    .then((res) => {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.arrayBuffer();
    })
    .then((buf) => {
      const bitArr = new BitArray(new Uint8Array(buf));
      callback(filename, bitArr);
    })
    .catch((err) => {
      console.error("[mod-to-skode] Failed to fetch demo module:", err);
    });
}

// Curated collection of 100% verified classic Amiga .MOD modules hosted on The Mod Archive (modarchive.org)
// Direct downloads use api.modarchive.org/downloads.php with Access-Control-Allow-Origin: * and long-term public caching.
export const MODARCHIVE_CATALOG = [
  { id: 57925, filename: "space_debris.mod", title: "Space Debris", artist: "Captain" },
  { id: 40475, filename: "ELYSIUM.MOD", title: "Elysium", artist: "Jeroen Tel" },
  { id: 42560, filename: "GSLINGER.MOD", title: "Gunslinger", artist: "Firefox" },
  { id: 59344, filename: "stardstm.mod", title: "Stardust Memories", artist: "Jochen Hippel" },
  { id: 101789, filename: "musiklinjen.mod", title: "Musiklinjen", artist: "Curt Cool" },
  { id: 99684, filename: "hymn_to_aurora.mod", title: "Hymn to Aurora", artist: "Kusma" },
  { id: 66334, filename: "tempest-acidjazz.mod", title: "Acid Jazz", artist: "Tempest" },
  { id: 167100, filename: "jogeir_liljedahl_-_addiction.mod", title: "Addiction", artist: "Jogeir Liljedahl" },
  { id: 214414, filename: "beyond_music.mod", title: "Beyond Music", artist: "Moby" },
  { id: 35344, filename: "DOPE.MOD", title: "Dope", artist: "Oncle Tom" },
  { id: 104644, filename: "physical_presence.mod", title: "Physical Presence", artist: "Firefox" },
  { id: 54299, filename: "SHADOWRU.MOD", title: "Shadowrun", artist: "Maniacs of Noise" },
  { id: 79054, filename: "echoing.mod", title: "Echoing", artist: "Dubmood" },
  { id: 59601, filename: "12TH.MOD", title: "12th Warrior", artist: "Groo" },
  { id: 211324, filename: "creamof.mod", title: "Cream of the Earth", artist: "Romeo Knight" },
  { id: 164407, filename: "random_voice_-_monday.mod", title: "Monday", artist: "Random Voice" },
  { id: 35151, filename: "bananasplit.mod", title: "Banana Split", artist: "Groo" },
  { id: 211598, filename: "street_jungle.mod", title: "Street Jungle", artist: "Dr. Awesome" },
  { id: 56660, filename: "projectx.mod", title: "Project-X", artist: "Allister Brimble" },
  { id: 40748, filename: "FOUNTAIN.MOD", title: "Fountain of Sighs", artist: "Tip & Mantronix" },
  { id: 37620, filename: "class09.mod", title: "Classic 09", artist: "Audiomonster" },
  { id: 126990, filename: "aftertouch.mod", title: "Aftertouch", artist: "Jesper Kyd" },
  { id: 186736, filename: "amegas.mod", title: "Amegas", artist: "Karsten Obarski" },
  { id: 104882, filename: "crystalhammer.mod", title: "Crystal Hammer", artist: "Karsten Obarski" },
  { id: 174955, filename: "professional_tracker.mod", title: "Professional Tracker", artist: "Hoffman & Daytripper" },
  { id: 82262, filename: "apoplexy.mod", title: "Apoplexy", artist: "Moby" },
  { id: 67779, filename: "playingw.mod", title: "Playing With Fire", artist: "Romeo Knight" },
  { id: 37611, filename: "desert2.mod", title: "Desert Dream", artist: "Laxity" },
  { id: 47057, filename: "KLISJE.MOD", title: "Klisje paa Klisje", artist: "Walkman" },
  { id: 106484, filename: "tiny_tunes.mod", title: "Tiny Tunes", artist: "Uncle Tom" },
  { id: 77604, filename: "sirens.mod", title: "Sirens", artist: "Firefox" },
  { id: 214567, filename: "4mat_driving.mod", title: "Driving", artist: "4mat" },
  { id: 215379, filename: "axelf.mod", title: "Axel F", artist: "Heatbeat" },
  { id: 104178, filename: "nearly_there.mod", title: "Nearly There", artist: "Groo" },
  { id: 67116, filename: "skogen11.mod", title: "Skogen 11", artist: "Zodiak" },
  { id: 66036, filename: "4mats-madness.mod", title: "4mat's Madness", artist: "4mat" },
  { id: 53421, filename: "paul.mod", title: "Paul", artist: "Laxity" },
  { id: 104811, filename: "popcorn_remix.mod", title: "Popcorn Remix", artist: "Tip" },
  { id: 185270, filename: "h0ffman_-_eon.mod", title: "Eon", artist: "h0ffman" },
  { id: 65878, filename: "fleshbrain-sauron.mod", title: "Fleshbrain", artist: "Sauron" },
  { id: 39162, filename: "corruption.mod", title: "Corruption", artist: "Tip" },
  { id: 37594, filename: "class01.mod", title: "Classic 01", artist: "Audiomonster" },
  { id: 33431, filename: "ambpower.mod", title: "Ambiance Power", artist: "Groo" },
  { id: 55789, filename: "scrambld.mod", title: "Scrambled", artist: "Maniacs of Noise" },
  { id: 105709, filename: "trans_atlantic.mod", title: "Trans Atlantic", artist: "Firefox" },
  { id: 38520, filename: "dirt.mod", title: "Dirt", artist: "Jesper Kyd" },
  { id: 68804, filename: "interference.mod", title: "Interference", artist: "Sanity" },
  { id: 67602, filename: "radix-mountain_king.mod", title: "Mountain King", artist: "Radix" },
  { id: 171453, filename: "purple_motion_-_sundance.mod", title: "Sundance", artist: "Purple Motion" },
  { id: 67101, filename: "chubb1-1.mod", title: "Chubb 1-1", artist: "Uncle Tom" },
  { id: 116659, filename: "1989-a_number.mod", title: "1989: A Number", artist: "Tip" },
  { id: 177642, filename: "axel_f_-_dj_metune.mod", title: "Axel F Remix", artist: "DJ MeTune" },
  { id: 40293, filename: "cyberrid.mod", title: "Cyberride", artist: "Jesper Kyd" },
  { id: 67120, filename: "skogen14.mod", title: "Skogen 14", artist: "Zodiak" },
  { id: 105634, filename: "oro_incenso-orig.mod", title: "Oro Incenso", artist: "Moby" },
  { id: 61595, filename: "vvertur.mod", title: "Vvertur", artist: "Laxity" },
  { id: 42781, filename: "galaxyii.mod", title: "Galaxy II", artist: "Jesper Kyd" },
  { id: 114971, filename: "tilbury_fair.mod", title: "Tilbury Fair", artist: "4mat" },
  { id: 91803, filename: "spacedel_short.mod", title: "Space Delay", artist: "Kusma" },
  { id: 108484, filename: "mortimers_chipdisko.mod", title: "Chip Disko", artist: "Mortimer Twang" },
  { id: 172266, filename: "hoffman_-_the_hunter.mod", title: "The Hunter", artist: "Hoffman" },
  { id: 59808, filename: "1990chip.mod", title: "1990 Chip", artist: "Walkman" }
];

let shuffledCatalogQueue = [];
let lastRandomTrackId = null;

function nextShuffledTrack() {
  if (shuffledCatalogQueue.length === 0) {
    shuffledCatalogQueue = MODARCHIVE_CATALOG.slice();
    for (let i = shuffledCatalogQueue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = shuffledCatalogQueue[i];
      shuffledCatalogQueue[i] = shuffledCatalogQueue[j];
      shuffledCatalogQueue[j] = tmp;
    }
    if (
      shuffledCatalogQueue.length > 1 &&
      shuffledCatalogQueue[shuffledCatalogQueue.length - 1].id === lastRandomTrackId
    ) {
      const tmp = shuffledCatalogQueue[0];
      shuffledCatalogQueue[0] = shuffledCatalogQueue[shuffledCatalogQueue.length - 1];
      shuffledCatalogQueue[shuffledCatalogQueue.length - 1] = tmp;
    }
  }
  const track = shuffledCatalogQueue.pop();
  lastRandomTrackId = track.id;
  return track;
}

export function fetchRandomModArchive(onStart, onSuccess, onError) {
  const track = nextShuffledTrack();
  const url = `https://api.modarchive.org/downloads.php?moduleid=${track.id}#${track.filename}`;

  if (onStart) {
    onStart(track.title, track.artist, track.id);
  }

  fetch(url)
    .then((res) => {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.arrayBuffer();
    })
    .then((buf) => {
      const bitArr = new BitArray(new Uint8Array(buf));
      onSuccess(track.filename, bitArr, track.id, track.title, track.artist);
    })
    .catch((err) => {
      console.error("[mod-to-skode] Failed to fetch ModArchive track:", err);
      if (onError) onError(err.message || "Network error");
    });
}

export function checkInitialUrl(onStart, onSuccess, onError) {
  if (typeof window === "undefined" || !window.location) return;

  const params = new URLSearchParams(window.location.search);
  let raw = params.get("url") || params.get("mod") || params.get("module") || params.get("id");

  if (!raw && window.location.hash) {
    const h = window.location.hash.replace(/^#/, "");
    if (h.includes("=")) {
      const hp = new URLSearchParams(h);
      raw = hp.get("url") || hp.get("mod") || hp.get("id");
    } else if (h.length > 1 && !h.startsWith("/")) {
      raw = h;
    }
  }

  if (!raw) return;

  raw = decodeURIComponent(raw).trim();

  // 1. Check if raw matches any catalog entry by ID, filename, or title/keyword
  const cleanKey = raw.toLowerCase().replace(/\.mod$/i, "");
  const numId = parseInt(raw, 10);

  let catalogTrack = MODARCHIVE_CATALOG.find((t) => {
    if (numId && t.id === numId) return true;
    const fClean = t.filename.toLowerCase().replace(/\.mod$/i, "");
    if (fClean === cleanKey) return true;
    const tClean = t.title.toLowerCase().replace(/[^a-z0-9]/g, "");
    const kClean = cleanKey.replace(/[^a-z0-9]/g, "");
    if (tClean === kClean && kClean.length > 2) return true;
    if (
      cleanKey.includes("the_hunter") ||
      cleanKey.includes("the hunter") ||
      cleanKey.includes("hunter")
    ) {
      return t.id === 172266;
    }
    return false;
  });

  // Also check if raw is a URL like https://api.modarchive.org/downloads.php?moduleid=172266
  if (!catalogTrack && raw.includes("moduleid=")) {
    const m = raw.match(/moduleid=(\d+)/);
    if (m) {
      const mid = parseInt(m[1], 10);
      catalogTrack = MODARCHIVE_CATALOG.find((t) => t.id === mid);
    }
  }

  if (catalogTrack) {
    if (onStart) onStart(catalogTrack.title, catalogTrack.artist, catalogTrack.id);

    const primaryUrl = `https://api.modarchive.org/downloads.php?moduleid=${catalogTrack.id}#${catalogTrack.filename}`;
    const fallbackLocalUrl = typeof window !== "undefined" ? new URL(`demos/${catalogTrack.filename}`, getAppBaseUrl()).href : `demos/${catalogTrack.filename}`;
    const safetyLocalUrl = typeof window !== "undefined" ? new URL(`demos/space_debris.mod`, getAppBaseUrl()).href : `demos/space_debris.mod`;

    fetch(primaryUrl)
      .then((res) => {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.arrayBuffer();
      })
      .then((buf) => {
        const bitArr = new BitArray(new Uint8Array(buf));
        onSuccess(catalogTrack.filename, bitArr, catalogTrack.id, catalogTrack.title, catalogTrack.artist);
      })
      .catch((primaryErr) => {
        console.warn("[mod-to-skode] Primary ModArchive download failed, trying local bundled copy:", primaryErr);
        fetch(fallbackLocalUrl)
          .then((res) => {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.arrayBuffer();
          })
          .then((buf) => {
            const bitArr = new BitArray(new Uint8Array(buf));
            onSuccess(catalogTrack.filename, bitArr, catalogTrack.id, catalogTrack.title, catalogTrack.artist + " (Offline Bundled)");
          })
          .catch((fallbackErr) => {
            console.warn("[mod-to-skode] Local copy failed, falling back to Space Debris demo:", fallbackErr);
            fetch(safetyLocalUrl)
              .then((res) => res.arrayBuffer())
              .then((buf) => {
                const bitArr = new BitArray(new Uint8Array(buf));
                onSuccess("space_debris.mod", bitArr, 57925, "Space Debris (Fallback Demo)", "Captain");
              })
              .catch((err) => {
                if (onError) onError("Failed to load module: " + (primaryErr.message || "Network error"));
              });
          });
      });
    return;
  }

  // 2. Generic URL
  let targetUrl = raw;
  let filename = "module.mod";

  try {
    const parsed = new URL(raw, getAppBaseUrl());
    targetUrl = parsed.href;
    const pathParts = parsed.pathname.split("/");
    const lastPart = pathParts[pathParts.length - 1];
    if (lastPart && (lastPart.endsWith(".mod") || lastPart.endsWith(".MOD"))) {
      filename = lastPart;
    } else if (parsed.hash && parsed.hash.includes(".mod")) {
      filename = parsed.hash.replace(/^#/, "");
    }
  } catch (e) {}

  if (onStart) onStart(filename, "Remote Source", 0);

  fetch(targetUrl)
    .then((res) => {
      if (!res.ok) throw new Error("HTTP " + res.status);
      return res.arrayBuffer();
    })
    .then((buf) => {
      const bitArr = new BitArray(new Uint8Array(buf));
      onSuccess(filename, bitArr, 0, filename, "Remote Track");
    })
    .catch((err) => {
      console.warn("[mod-to-skode] Remote URL failed, falling back to Space Debris demo:", err);
      const safetyUrl = typeof window !== "undefined" ? new URL("demos/space_debris.mod", getAppBaseUrl()).href : "demos/space_debris.mod";
      fetch(safetyUrl)
        .then((res) => res.arrayBuffer())
        .then((buf) => {
          const bitArr = new BitArray(new Uint8Array(buf));
          onSuccess("space_debris.mod", bitArr, 57925, "Space Debris (Fallback Demo)", "Captain");
        })
        .catch(() => {
          if (onError) onError("Could not reach " + targetUrl + " (" + (err.message || "Network error") + ")");
        });
    });
}


