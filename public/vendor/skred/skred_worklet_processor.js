// Standalone Single-Threaded Skred AudioWorkletProcessor
// Runs the pure DSP engine on the browser's real-time audio thread
// Completely isolated from UI rendering, GC pauses, and main-thread load
// Zero SharedArrayBuffer requirement — 100% compatible with itch.io iframes

// Polyfill TextDecoder and TextEncoder in AudioWorkletGlobalScope if not present
if (typeof TextDecoder === "undefined") {
  globalThis.TextDecoder = class TextDecoder {
    constructor(encoding = "utf-8") { this.encoding = encoding; }
    decode(uint8array) {
      if (!uint8array || uint8array.length === 0) return "";
      let s = "";
      let i = 0;
      while (i < uint8array.length) {
        let b = uint8array[i++];
        if (b < 128) {
          s += String.fromCharCode(b);
        } else if (b > 191 && b < 224) {
          s += String.fromCharCode(((b & 31) << 6) | (uint8array[i++] & 63));
        } else if (b > 223 && b < 240) {
          s += String.fromCharCode(((b & 15) << 12) | ((uint8array[i++] & 63) << 6) | (uint8array[i++] & 63));
        } else {
          let cp = (((b & 7) << 18) | ((uint8array[i++] & 63) << 12) | ((uint8array[i++] & 63) << 6) | (uint8array[i++] & 63)) - 0x10000;
          s += String.fromCharCode((cp >> 10) + 0xD800, (cp & 0x3FF) + 0xDC00);
        }
      }
      return s;
    }
  };
}

if (typeof TextEncoder === "undefined") {
  globalThis.TextEncoder = class TextEncoder {
    encode(string) {
      const utf8 = [];
      for (let i = 0; i < string.length; i++) {
        let charcode = string.charCodeAt(i);
        if (charcode < 0x80) utf8.push(charcode);
        else if (charcode < 0x800) {
          utf8.push(0xc0 | (charcode >> 6), 0x80 | (charcode & 0x3f));
        } else if (charcode < 0xd800 || charcode >= 0xe000) {
          utf8.push(0xe0 | (charcode >> 12), 0x80 | ((charcode >> 6) & 0x3f), 0x80 | (charcode & 0x3f));
        } else {
          i++;
          charcode = 0x10000 + (((charcode & 0x3ff) << 10) | (string.charCodeAt(i) & 0x3ff));
          utf8.push(0xf0 | (charcode >> 18), 0x80 | ((charcode >> 12) & 0x3f), 0x80 | ((charcode >> 6) & 0x3f), 0x80 | (charcode & 0x3f));
        }
      }
      return new Uint8Array(utf8);
    }
  };
}

if (typeof URL === "undefined") {
  globalThis.URL = class URL {
    constructor(url, base) {
      if (!base) {
        this.href = String(url);
      } else {
        const b = String(base).replace(/\/[^\/]*$/, '/');
        this.href = b + String(url).replace(/^\/+/, '');
      }
    }
    toString() { return this.href; }
  };
}

if (typeof performance === "undefined") {
  const perfEpoch = Date.now();
  globalThis.performance = {
    timeOrigin: perfEpoch,
    now: () => {
      if (typeof currentTime === "number" && currentTime > 0) {
        return currentTime * 1000.0;
      }
      return Date.now() - perfEpoch;
    }
  };
}

if (typeof setTimeout === "undefined") {
  globalThis.setTimeout = (cb, ms, ...args) => { cb(...args); return 0; };
  globalThis.clearTimeout = () => {};
}

if (typeof setInterval === "undefined") {
  let _workletIntervalId = 1;
  globalThis.setInterval = () => _workletIntervalId++;
  globalThis.clearInterval = () => {};
}

if (typeof fetch === "undefined") {
  globalThis.fetch = () => Promise.reject(new Error("fetch is not supported in AudioWorkletGlobalScope"));
}

import createModule from "./skred_worklet_engine.js";

const MAX_EVENTS_BATCH = 64;
const EVENT_SIZE = 72;

class SkredWorkletProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super(options);
    this.module = null;
    this.leftPtr = 0;
    this.rightPtr = 0;
    this.inLeftPtr = 0;
    this.inRightPtr = 0;
    this.tapLeftPtr = 0;
    this.tapRightPtr = 0;
    this.scopeTapSource = 0;
    this.eventsBuffer = 0;
    this.ready = false;
    this.initializing = false;
    this.commandQueue = [];
    this.sampleRate = (options && options.processorOptions && options.processorOptions.sampleRate) || 48000;
    this.cmdBufferPtr = 0;
    this.cmdBufferSize = 4096;
    this.midiBufferPtr = 0;
    this.midiBufferSize = 16;
    this.logClsPtr = 0;
    this.logLinePtr = 0;
    this.logLineSize = 1024;

    this.port.onmessage = (event) => {
      this.handleMessage(event.data);
    };

    const initialBinary = options && options.processorOptions && options.processorOptions.wasmBinary;
    if (initialBinary) {
      this.init(initialBinary);
    }
  }

  async init(wasmBinary) {
    if (this.ready || this.initializing) return;
    if (!wasmBinary) {
      console.warn("[SkredWorklet] init called without wasmBinary, waiting for message port...");
      return;
    }
    this.initializing = true;
    try {
      const moduleConfig = {
        locateFile: (path) => path,
        instantiateWasm: (imports, successCallback) => {
          WebAssembly.instantiate(wasmBinary, imports).then((output) => {
            const instance = output.instance || output;
            const module = output.module || null;
            successCallback(instance, module);
          }).catch((err) => {
            console.error("[SkredWorklet] instantiateWasm error:", err);
            this.port.postMessage({ type: "error", error: String(err) });
          });
          return {}; // Signals async instantiation to Emscripten
        }
      };
      this.module = await createModule(moduleConfig);
      const startRes = this.module._skred_start_headless(128, Math.floor(this.sampleRate));
      this.leftPtr = this.module._malloc(128 * 4);
      this.rightPtr = this.module._malloc(128 * 4);
      this.inLeftPtr = this.module._malloc(128 * 4);
      this.inRightPtr = this.module._malloc(128 * 4);
      this.tapLeftPtr = this.module._malloc(128 * 4);
      this.tapRightPtr = this.module._malloc(128 * 4);
      this.cmdBufferPtr = this.module._malloc(this.cmdBufferSize);
      this.midiBufferPtr = this.module._malloc(this.midiBufferSize);
      this.logClsPtr = this.module._malloc(4);
      this.logLinePtr = this.module._malloc(this.logLineSize);
      if (typeof this.module._skred_control_event_poll === "function") {
        this.eventsBuffer = this.module._malloc(MAX_EVENTS_BATCH * EVENT_SIZE);
      }
      this.ready = (startRes === 0);
      this.initializing = false;
      if (!this.ready) {
        throw new Error(`skred_start_headless failed (rc=${startRes})`);
      }
      if (typeof this.module._skred_logger === "function") {
        try { this.module._skred_logger(1); } catch (e) {}
      }

      this.port.postMessage({
        type: "ready",
        version: this.getVersion(),
        sampleRate: this.sampleRate,
      });

      // Drain any commands queued before initialization completed
      while (this.commandQueue.length > 0) {
        const item = this.commandQueue.shift();
        if (typeof item === "string") {
          this.executeCommand(item);
        } else if (item && item.type === "script") {
          this.writeScript(item.script, item.cmd);
        } else if (item && item.type === "file") {
          this.writeFile(item.path, item.data, item.cmd);
        }
      }
      this.pendingSeqSnapshot = false;
      this.sendSeqSnapshot();
    } catch (err) {
      this.initializing = false;
      console.error("[SkredWorklet] Initialization error:", err);
      this.port.postMessage({ type: "error", error: String(err) });
    }
  }

  getVersion() {
    if (!this.module || typeof this.module._skred_version !== "function") return "unknown";
    try {
      const ptr = this.module._skred_version();
      return ptr && typeof this.module.UTF8ToString === "function" ? this.module.UTF8ToString(ptr) : "unknown";
    } catch (e) {
      return "unknown";
    }
  }

  handleMessage(data) {
    if (!data) return;
    if (data.type === "cmd") {
      if (this.ready) {
        this.executeCommand(data.text);
      } else {
        this.commandQueue.push(data.text);
      }
    } else if (data.type === "script") {
      if (this.ready) {
        this.writeScript(data.script, data.cmd);
      } else {
        this.commandQueue.push(data);
      }
    } else if (data.type === "file") {
      if (this.ready) {
        this.writeFile(data.path, data.data, data.cmd);
      } else {
        this.commandQueue.push(data);
      }
    } else if (data.type === "unlink" || data.type === "remove_file") {
      this.removeFile(data.path);
    } else if (data.type === "read_file") {
      let bytes = null;
      let err = "";
      try {
        if (this.module && this.module.FS && data.path) {
          const cleanPath = data.path.startsWith("/") ? data.path : "/" + data.path;
          bytes = this.module.FS.readFile(cleanPath, { encoding: "binary" });
        } else {
          err = "Worklet FS unavailable";
        }
      } catch (e) {
        err = e && e.message ? e.message : String(e);
      }
      this.port.postMessage({ type: "file_data", reqId: data.reqId, path: data.path, data: bytes, error: err });
    } else if (data.type === "midi" && data.bytes && this.ready && this.module) {
      const len = Math.min(data.bytes.length | 0, this.midiBufferSize);
      if (len > 0 && this.midiBufferPtr && typeof this.module._skred_midi_inject_raw === "function") {
        const heap = this.module.HEAPU8;
        for (let i = 0; i < len; i++) {
          heap[this.midiBufferPtr + i] = data.bytes[i] & 0xFF;
        }
        this.module._skred_midi_inject_raw(this.midiBufferPtr, len);
      }
    } else if (data.type === "features") {
      const ptr = (this.module && typeof this.module._skred_features === "function") ? this.module._skred_features() : 0;
      const text = ptr ? this.module.UTF8ToString(ptr) : "";
      this.port.postMessage({ type: "features", text });
    } else if (data.type === "seq_snapshot") {
      if (!this.ready || !this.module) {
        this.pendingSeqSnapshot = true;
      } else {
        this.sendSeqSnapshot();
      }
    } else if (data.type === "rack_action" && this.ready && this.module) {
      const m = this.module;
      const a = data.action;
      try {
        if (a === "gain" && typeof m._skred_container_set_gain === "function") {
          m._skred_container_set_gain(data.id | 0, Number(data.value) || 0);
        } else if (a === "mute" && typeof m._skred_container_set_mute === "function") {
          m._skred_container_set_mute(data.id | 0, data.value ? 1 : 0);
        } else if (a === "rate" && typeof m._skred_container_set_rate === "function") {
          m._skred_container_set_rate(data.id | 0, Number(data.value) || 1);
        } else if (a === "track" && typeof m._skred_container_set_track === "function") {
          m._skred_container_set_track(data.id | 0, data.value | 0);
        } else if (a === "scene" && typeof m._skred_container_cue_scene === "function") {
          m._skred_container_cue_scene(data.id | 0, data.scene | 0, data.immediate ? 1 : 0);
        } else if (a === "pattern" && typeof m._skred_container_cue_pattern === "function") {
          m._skred_container_cue_pattern(data.id | 0, data.pattern | 0, data.state | 0);
        } else if (a === "unload" && typeof m._skred_container_unload === "function") {
          m._skred_container_unload(data.id | 0);
        } else if (a === "song_cue" && typeof m._skred_song_cue === "function") {
          m._skred_song_cue(data.step | 0, data.immediate ? 1 : 0);
        } else if (a === "song_stop" && typeof m._skred_song_stop === "function") {
          m._skred_song_stop();
        }
      } catch (err) {
        console.warn("[SkredWorklet] rack_action error:", err);
      }
      if (data.refresh !== false) this.sendSeqSnapshot();
    } else if (data.type === "scope_tap" && this.ready && this.module) {
      const src = data.source | 0;
      const idx = data.index | 0;
      if (typeof this.module._skred_scope_tap_set === "function") {
        if (this.module._skred_scope_tap_set(src, idx) === 0) {
          this.scopeTapSource = src;
        }
      }
    } else if (data.type === "wave_preview") {
      this.sendWavePreview(data.id | 0, data.points | 0);
    } else if (data.type === "wave_list_user") {
      this.sendWaveListUser();
    } else if (data.type === "wave_set_loop") {
      this.handleWaveSetLoop(data);
    } else if (data.type === "wave_set_one_shot") {
      this.handleWaveSetOneShot(data);
    } else if (data.type === "wave_cue_set") {
      this.handleWaveCueSet(data);
    } else if (data.type === "wave_cue_delete") {
      this.handleWaveCueDelete(data);
    } else if (data.type === "pattern_steps") {
      this.sendPatternSteps(data.ctrId !== undefined ? (data.ctrId | 0) : -1, data.pattern | 0);
    } else if (data.type === "pattern_edit") {
      this.handlePatternEdit(data);
    } else if (data.type === "pattern_set_length") {
      this.handlePatternSetLength(data);
    } else if (data.type === "pattern_delete_step") {
      this.handlePatternDeleteStep(data);
    } else if (data.type === "pattern_insert_step") {
      this.handlePatternInsertStep(data);
    } else if (data.type === "graph") {
      const ptr = (this.module && typeof this.module._skred_voice_graph === "function")
        ? this.module._skred_voice_graph(data.voice || 0, 1, data.depth || 0) : 0;
      const text = ptr ? this.module.UTF8ToString(ptr) : "";
      this.port.postMessage({ type: "graph", text });
    } else if (data.type === "init" && !this.ready && !this.initializing) {
      if (data.sampleRate) this.sampleRate = data.sampleRate;
      this.init(data.wasmBinary);
    }
  }

  sendWavePreview(id, points) {
    const m = this.module;
    if (!m || !this.ready || typeof m._skred_wave_size !== "function" || typeof m._skred_wave_data !== "function") {
      this.port.postMessage({ type: "wave_preview", id, size: 0, mode: "empty" });
      return;
    }
    const maxPts = Math.max(64, Math.min(1024, points || 320));
    const size = m._skred_wave_size(id) | 0;
    const ptr = size > 0 ? m._skred_wave_data(id) : 0;
    const namePtr = (typeof m._skred_wave_name === "function") ? m._skred_wave_name(id) : 0;
    const srcPtr = (typeof m._skred_wave_source === "function") ? m._skred_wave_source(id) : 0;
    const name = namePtr ? m.UTF8ToString(namePtr) : "";
    const source = srcPtr ? m.UTF8ToString(srcPtr) : "";
    const oneShot = (typeof m._skred_wave_one_shot === "function") ? (m._skred_wave_one_shot(id) | 0) : 0;
    const loopEnabled = (typeof m._skred_wave_loop_enabled === "function") ? (m._skred_wave_loop_enabled(id) | 0) : 0;
    const loopStart = (typeof m._skred_wave_loop_start === "function") ? (m._skred_wave_loop_start(id) | 0) : 0;
    const loopEnd = (typeof m._skred_wave_loop_end === "function") ? (m._skred_wave_loop_end(id) | 0) : 0;
    const readonly = (typeof m._skred_wave_readonly === "function") ? (m._skred_wave_readonly(id) | 0) : (id < 100 ? 1 : 0);
    const cues = [];
    if (typeof m._skred_wave_cue_count === "function") {
      const nCues = m._skred_wave_cue_count(id) | 0;
      for (let c = 0; c < nCues; c++) {
        const start = (typeof m._skred_wave_cue_start === "function") ? (m._skred_wave_cue_start(id, c) >>> 0) : 0;
        const end = (typeof m._skred_wave_cue_end === "function") ? (m._skred_wave_cue_end(id, c) >>> 0) : start;
        const lp = (typeof m._skred_wave_cue_label === "function") ? m._skred_wave_cue_label(id, c) : 0;
        const label = lp ? m.UTF8ToString(lp) : `cue${c}`;
        cues.push({ start, end, label });
      }
    }
    if (size <= 0 || !ptr) {
      this.port.postMessage({
        type: "wave_preview", id, size, mode: "empty",
        name, source, oneShot, loopEnabled, loopStart, loopEnd, readonly, cues,
      });
      return;
    }
    const base = ptr >>> 2;
    const heap = m.HEAPF32;
    if (size <= maxPts) {
      const samples = new Float32Array(size);
      for (let i = 0; i < size; i++) samples[i] = heap[base + i];
      this.port.postMessage({
        type: "wave_preview", id, size, mode: "line", samples,
        name, source, oneShot, loopEnabled, loopStart, loopEnd, readonly, cues,
      }, [samples.buffer]);
    } else {
      const mins = new Float32Array(maxPts);
      const maxs = new Float32Array(maxPts);
      for (let b = 0; b < maxPts; b++) {
        const s0 = Math.floor((b * size) / maxPts);
        const s1 = Math.max(s0 + 1, Math.floor(((b + 1) * size) / maxPts));
        const stride = Math.max(1, Math.floor((s1 - s0) / 32));
        let lo = heap[base + s0];
        let hi = lo;
        for (let i = s0 + stride; i < s1; i += stride) {
          const v = heap[base + i];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        mins[b] = lo;
        maxs[b] = hi;
      }
      this.port.postMessage({
        type: "wave_preview", id, size, mode: "minmax", mins, maxs,
        name, source, oneShot, loopEnabled, loopStart, loopEnd, readonly, cues,
      }, [mins.buffer, maxs.buffer]);
    }
  }

  handleWaveSetLoop(data) {
    const m = this.module;
    const id = data.id | 0;
    if (m && this.ready && typeof m._skred_wave_set_loop === "function") {
      m._skred_wave_set_loop(id, data.enabled ? 1 : 0, data.start | 0, data.end | 0);
    }
    this.sendWavePreview(id, data.points || 320);
  }

  handleWaveSetOneShot(data) {
    const m = this.module;
    const id = data.id | 0;
    if (m && this.ready && typeof m._skred_wave_set_one_shot === "function") {
      m._skred_wave_set_one_shot(id, data.oneShot ? 1 : 0);
    }
    this.sendWavePreview(id, data.points || 320);
  }

  handleWaveCueSet(data) {
    const m = this.module;
    const id = data.id | 0;
    const cueIdx = data.cueIdx !== undefined ? (data.cueIdx | 0) : -1;
    const start = Math.max(0, data.start | 0);
    const end = Math.max(start, data.end !== undefined ? (data.end | 0) : start);
    const label = typeof data.label === "string" ? data.label : "";
    if (m && this.ready && typeof m._skred_wave_cue_set === "function") {
      const cap = Math.max(16, label.length * 4 + 4);
      const ptr = m._malloc(cap);
      if (ptr) {
        try {
          m.stringToUTF8(label, ptr, cap);
          m._skred_wave_cue_set(id, cueIdx, start >>> 0, end >>> 0, ptr);
        } finally {
          m._free(ptr);
        }
      }
    }
    this.sendWavePreview(id, data.points || 320);
  }

  handleWaveCueDelete(data) {
    const m = this.module;
    const id = data.id | 0;
    const cueIdx = data.cueIdx | 0;
    if (m && this.ready && typeof m._skred_wave_cue_delete === "function") {
      m._skred_wave_cue_delete(id, cueIdx);
    }
    this.sendWavePreview(id, data.points || 320);
  }

  sendWaveListUser() {
    const m = this.module;
    const items = [];
    if (m && this.ready && typeof m._skred_wave_size === "function") {
      for (let id = 100; id <= 1299; id++) {
        const size = m._skred_wave_size(id) | 0;
        if (size > 0) {
          const namePtr = (typeof m._skred_wave_name === "function") ? m._skred_wave_name(id) : 0;
          const srcPtr = (typeof m._skred_wave_source === "function") ? m._skred_wave_source(id) : 0;
          const oneShot = (typeof m._skred_wave_one_shot === "function") ? (m._skred_wave_one_shot(id) | 0) : 0;
          items.push({
            id,
            size,
            name: namePtr ? m.UTF8ToString(namePtr) : "",
            source: srcPtr ? m.UTF8ToString(srcPtr) : "",
            oneShot: oneShot !== 0,
          });
        }
      }
    }
    this.port.postMessage({ type: "wave_list_user", items });
  }

  sendPatternSteps(ctrId, pattern) {
    const m = this.module;
    if (!m || !this.ready || typeof m._skred_container_pattern_step !== "function") {
      this.port.postMessage({ type: "pattern_steps", ctrId, pattern, physId: -1, count: 0, pointer: -1, title: "", steps: [] });
      return;
    }
    let count = 0;
    let pointer = -1;
    let physId = pattern;
    let title = "";
    const bufSize = 512;
    const bufPtr = m._malloc(bufSize);
    const pInfoPtr = (ctrId >= 0) ? m._malloc(128) : 0;
    const steps = [];
    try {
      if (ctrId >= 0 && pInfoPtr && typeof m._skred_container_pattern_snapshot === "function") {
        if (m._skred_container_pattern_snapshot(ctrId, pattern, pInfoPtr) === 0) {
          const pdv = new DataView(m.HEAPU8.buffer, pInfoPtr, 100);
          physId = pdv.getInt16(2, true);
          count = pdv.getInt32(16, true);
          pointer = pdv.getInt32(20, true);
          title = m.UTF8ToString(pInfoPtr + 36, 64);
        }
      } else if (ctrId < 0) {
        if (typeof m._skred_pattern_step_count === "function") {
          count = m._skred_pattern_step_count(pattern) | 0;
        }
        if (typeof m._skred_pattern_title === "function") {
          const tp = m._skred_pattern_title(pattern);
          title = tp ? m.UTF8ToString(tp) : "";
        }
      }
      const clamped = Math.max(0, Math.min(4096, count));
      if (bufPtr) {
        for (let s = 0; s < clamped; s++) {
          const rc = m._skred_container_pattern_step(ctrId, pattern, s, bufPtr, bufSize);
          steps.push(rc === 0 ? m.UTF8ToString(bufPtr) : "");
        }
      }
    } catch (err) {
      console.warn("[SkredWorklet] sendPatternSteps error:", err);
    } finally {
      if (bufPtr) m._free(bufPtr);
      if (pInfoPtr) m._free(pInfoPtr);
    }
    this.port.postMessage({ type: "pattern_steps", ctrId, pattern, physId, count: steps.length, pointer, title, steps });
  }

  handlePatternEdit(data) {
    const m = this.module;
    const ctrId = data.ctrId !== undefined ? (data.ctrId | 0) : -1;
    const pattern = data.pattern | 0;
    if (!m || !this.ready ||
        typeof m._skred_pattern_edit_begin !== "function" ||
        typeof m._skred_pattern_edit_step !== "function" ||
        typeof m._skred_pattern_edit_commit !== "function") {
      this.port.postMessage({ type: "pattern_edit_result", ok: false, ctrId, pattern, error: "Pattern edit API unavailable" });
      return;
    }
    const edits = Array.isArray(data.edits)
      ? data.edits
      : [{ step: data.step | 0, text: typeof data.text === "string" ? data.text : "" }];
    const phys = m._skred_pattern_edit_begin(ctrId, pattern);
    if (phys < 0) {
      this.port.postMessage({ type: "pattern_edit_result", ok: false, ctrId, pattern, error: "Pattern not found" });
      return;
    }
    let failedStep = -1;
    for (const ed of edits) {
      const s = ed.step | 0;
      const text = typeof ed.text === "string" ? ed.text : "";
      const cap = Math.max(16, text.length * 4 + 4);
      const ptr = m._malloc(cap);
      if (!ptr) { failedStep = s; break; }
      let rc = -1;
      try {
        m.stringToUTF8(text, ptr, cap);
        rc = m._skred_pattern_edit_step(ctrId, pattern, s, ptr);
      } finally {
        m._free(ptr);
      }
      if (rc !== 0) {
        failedStep = s;
        break;
      }
    }
    if (failedStep >= 0) {
      if (typeof m._skred_pattern_edit_abort === "function") {
        m._skred_pattern_edit_abort(ctrId, pattern);
      }
      this.port.postMessage({
        type: "pattern_edit_result",
        ok: false,
        ctrId,
        pattern,
        step: failedStep,
        error: `Skode compile error on step ${failedStep}`,
      });
      return;
    }
    m._skred_pattern_edit_commit(ctrId, pattern);
    this.port.postMessage({ type: "pattern_edit_result", ok: true, ctrId, pattern });
    this.sendPatternSteps(ctrId, pattern);
    this.sendSeqSnapshot();
  }

  handlePatternSetLength(data) {
    const m = this.module;
    const ctrId = data.ctrId !== undefined ? (data.ctrId | 0) : -1;
    const pattern = data.pattern | 0;
    const len = Math.max(0, Math.min(4096, data.length | 0));
    if (!m || !this.ready || typeof m._skred_pattern_set_length !== "function") {
      this.port.postMessage({ type: "pattern_edit_result", ok: false, ctrId, pattern, error: "Set length API unavailable" });
      return;
    }
    const rc = m._skred_pattern_set_length(ctrId, pattern, len);
    this.port.postMessage({ type: "pattern_edit_result", ok: rc === 0, ctrId, pattern, error: rc === 0 ? "" : "Failed to set length" });
    this.sendPatternSteps(ctrId, pattern);
    this.sendSeqSnapshot();
  }

  handlePatternDeleteStep(data) {
    const m = this.module;
    const ctrId = data.ctrId !== undefined ? (data.ctrId | 0) : -1;
    const pattern = data.pattern | 0;
    const step = data.step | 0;
    if (!m || !this.ready || typeof m._skred_pattern_delete_step !== "function") {
      this.port.postMessage({ type: "pattern_edit_result", ok: false, ctrId, pattern, error: "Delete step API unavailable" });
      return;
    }
    const rc = m._skred_pattern_delete_step(ctrId, pattern, step);
    this.port.postMessage({ type: "pattern_edit_result", ok: rc === 0, ctrId, pattern, error: rc === 0 ? "" : `Failed to delete step ${step}` });
    this.sendPatternSteps(ctrId, pattern);
    this.sendSeqSnapshot();
  }

  handlePatternInsertStep(data) {
    const m = this.module;
    const ctrId = data.ctrId !== undefined ? (data.ctrId | 0) : -1;
    const pattern = data.pattern | 0;
    const step = data.step | 0;
    const text = typeof data.text === "string" ? data.text : "-";
    if (!m || !this.ready || typeof m._skred_pattern_insert_step !== "function") {
      this.port.postMessage({ type: "pattern_edit_result", ok: false, ctrId, pattern, error: "Insert step API unavailable" });
      return;
    }
    const cap = Math.max(16, text.length * 4 + 4);
    const ptr = m._malloc(cap);
    let rc = -1;
    if (ptr) {
      try {
        m.stringToUTF8(text, ptr, cap);
        rc = m._skred_pattern_insert_step(ctrId, pattern, step, ptr);
      } finally {
        m._free(ptr);
      }
    }
    this.port.postMessage({ type: "pattern_edit_result", ok: rc === 0, ctrId, pattern, error: rc === 0 ? "" : `Failed to insert at step ${step}` });
    this.sendPatternSteps(ctrId, pattern);
    this.sendSeqSnapshot();
  }

  sendSeqSnapshot() {
    const m = this.module;
    if (!m) return;
    const activeScene = (typeof m._skred_scene_active === "function") ? m._skred_scene_active() : -1;
    const queuedScene = (typeof m._skred_scene_queued === "function") ? m._skred_scene_queued() : -1;
    const scenes = [];
    const patterns = [];
    for (let s = 0; s < 64; s++) {
      let title = "";
      if (typeof m._skred_scene_title === "function") {
        const ptr = m._skred_scene_title(s);
        title = ptr ? m.UTF8ToString(ptr) : "";
      }
      const scenePats = [];
      if (typeof m._skred_scene_pattern === "function") {
        for (let lane = 0; lane < 8; lane++) {
          const p = m._skred_scene_pattern(-1, s, lane);
          if (p >= 0) scenePats.push(p);
        }
      }
      const nextScene = (typeof m._skred_scene_next === "function") ? m._skred_scene_next(-1, s) : -1;
      const loops = (typeof m._skred_scene_loops === "function") ? m._skred_scene_loops(-1, s) : 0;
      if (title || scenePats.length > 0 || loops > 0 || s === activeScene || s === queuedScene) {
        scenes.push({ id: s, title, patterns: scenePats, nextScene, loops });
      }
    }
    for (let p = 0; p < 64; p++) {
      const steps = (typeof m._skred_pattern_step_count === "function") ? m._skred_pattern_step_count(p) : 0;
      const state = (typeof m._skred_pattern_state === "function") ? m._skred_pattern_state(p) : 0;
      const queued = (typeof m._skred_pattern_queued === "function") ? m._skred_pattern_queued(p) : 0;
      const muted = (typeof m._skred_pattern_muted === "function") ? m._skred_pattern_muted(p) : 0;
      const activeSteps = (steps > 0 && typeof m._skred_pattern_active_steps === "function")
        ? Math.max(0, m._skred_pattern_active_steps(-1, p) | 0) : -1;
      let title = "";
      if (typeof m._skred_pattern_title === "function") {
        const ptr = m._skred_pattern_title(p);
        title = ptr ? m.UTF8ToString(ptr) : "";
      }
      if (steps > 0 || state > 0 || queued > 0 || title) {
        patterns.push({ id: p, steps, activeSteps, state, queued, muted, title });
      }
    }
    const racks = [];
    let songActive = -1;
    if (typeof m._skred_song_active === "function") {
      songActive = m._skred_song_active();
    }
    const songDefined = [];
    if (typeof m._skred_song_step_defined === "function") {
      for (let st = 0; st < 16; st++) {
        if (m._skred_song_step_defined(st) > 0) songDefined.push(st);
      }
    }
    if (typeof m._skred_container_list === "function" &&
        typeof m._skred_container_snapshot_by_id === "function") {
      const idsPtr = m._malloc(32 * 4);
      const infoPtr = m._malloc(128);
      const pInfoPtr = m._malloc(128);
      if (idsPtr && infoPtr && pInfoPtr) {
        const nRacks = m._skred_container_list(idsPtr, 32);
        for (let i = 0; i < nRacks; i++) {
          const dvIds = new DataView(m.HEAPU8.buffer, idsPtr, 32 * 4);
          const cid = dvIds.getInt32(i * 4, true);
          if (m._skred_container_snapshot_by_id(cid, infoPtr) === 0) {
            const dv = new DataView(m.HEAPU8.buffer, infoPtr, 72);
            const rack = {
              id: dv.getInt16(0, true),
              generation: dv.getUint32(4, true),
              state: dv.getInt32(8, true),
              name: m.UTF8ToString(infoPtr + 12, 32),
              voiceLimit: dv.getUint16(44, true),
              patternLimit: dv.getUint16(46, true),
              gainDb: dv.getFloat32(48, true),
              muted: dv.getInt32(52, true) !== 0,
              rateScale: dv.getFloat32(56, true),
              trackId: dv.getInt32(60, true),
              activeScene: dv.getInt32(64, true),
              pendingScene: dv.getInt32(68, true),
              patterns: [],
              scenes: [],
            };
            if (typeof m._skred_container_pattern_snapshot === "function") {
              const pLim = Math.min(rack.patternLimit || 0, 32);
              for (let vp = 0; vp < pLim; vp++) {
                if (m._skred_container_pattern_snapshot(cid, vp, pInfoPtr) === 0) {
                  const pdv = new DataView(m.HEAPU8.buffer, pInfoPtr, 100);
                  const pState = pdv.getInt32(4, true);
                  const pQueued = pdv.getInt32(8, true);
                  const pMuted = pdv.getInt32(12, true) !== 0;
                  const pSteps = pdv.getInt32(16, true);
                  const pTitle = m.UTF8ToString(pInfoPtr + 36, 64);
                  const pActiveSteps = (pSteps > 0 && typeof m._skred_pattern_active_steps === "function")
                    ? Math.max(0, m._skred_pattern_active_steps(cid, vp) | 0) : -1;
                  if (pSteps > 0 || pState > 0 || pQueued > 0 || pTitle) {
                    rack.patterns.push({
                      id: vp,
                      physId: pdv.getInt16(2, true),
                      state: pState,
                      queued: pQueued,
                      muted: pMuted,
                      steps: pSteps,
                      activeSteps: pActiveSteps,
                      pointer: pdv.getInt32(20, true),
                      title: pTitle,
                    });
                  }
                }
              }
            }
            if (typeof m._skred_scene_pattern === "function" || typeof m._skred_container_scene_title === "function") {
              for (let vs = 0; vs < 16; vs++) {
                let sTitle = "";
                if (typeof m._skred_container_scene_title === "function") {
                  const tp = m._skred_container_scene_title(cid, vs);
                  sTitle = tp ? m.UTF8ToString(tp) : "";
                }
                const sPats = [];
                if (typeof m._skred_scene_pattern === "function") {
                  for (let lane = 0; lane < 8; lane++) {
                    const vp = m._skred_scene_pattern(cid, vs, lane);
                    if (vp >= 0) sPats.push(vp);
                  }
                }
                const sNext = (typeof m._skred_scene_next === "function") ? m._skred_scene_next(cid, vs) : -1;
                const sLoops = (typeof m._skred_scene_loops === "function") ? m._skred_scene_loops(cid, vs) : 0;
                if (sTitle || sPats.length > 0 || sLoops > 0) {
                  rack.scenes.push({ id: vs, title: sTitle, patterns: sPats, nextScene: sNext, loops: sLoops });
                }
              }
            }
            racks.push(rack);
          }
        }
      }
      if (idsPtr) m._free(idsPtr);
      if (infoPtr) m._free(infoPtr);
      if (pInfoPtr) m._free(pInfoPtr);
    }
    this.port.postMessage({ type: "seq_snapshot", activeScene, queuedScene, scenes, patterns, racks, songActive, songDefined });
  }

  ensureParentDirs(fs, path) {
    if (!fs || !path) return;
    const parts = path.split("/").filter(Boolean);
    let cur = path.startsWith("/") ? "" : ".";
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur === "." ? parts[i] : cur + "/" + parts[i];
      try { fs.mkdir(cur); } catch (e) {}
    }
  }

  writeFile(filePath, data, followUpCmd) {
    if (!this.module) return;
    try {
      if (this.module.FS && filePath && data) {
        const cleanPath = filePath.startsWith("/") ? filePath : "/" + filePath;
        const relPath = filePath.replace(/^\/+/, "");
        this.ensureParentDirs(this.module.FS, cleanPath);
        this.ensureParentDirs(this.module.FS, relPath);
        try { this.module.FS.writeFile(cleanPath, data); } catch (e) {}
        try { this.module.FS.writeFile(relPath, data); } catch (e) {}
      }
      if (followUpCmd) {
        this.executeCommand(followUpCmd);
      }
    } catch (err) {
      console.error("[SkredWorklet] Error writing file to VFS:", err);
      this.port.postMessage({ type: "error", error: String(err) });
    }
  }

  removeFile(filePath) {
    if (!this.module || !this.module.FS || !filePath) return;
    try {
      const cleanPath = filePath.startsWith("/") ? filePath : "/" + filePath;
      const relPath = filePath.replace(/^\/+/, "");
      try { this.module.FS.unlink(cleanPath); } catch (e) {}
      try { this.module.FS.unlink(relPath); } catch (e) {}
    } catch (err) {
      console.warn("[SkredWorklet] Error unlinking file:", err);
    }
  }

  writeScript(script, followUpCmd) {
    if (!this.module) return;
    try {
      if (this.module.FS) {
        try { this.module.FS.writeFile("/song.sk", script); } catch (e) {}
        try { this.module.FS.writeFile("song.sk", script); } catch (e) {}
      }
      if (followUpCmd) {
        this.executeCommand(followUpCmd);
      }
    } catch (err) {
      console.error("[SkredWorklet] Error writing script to VFS:", err);
      this.port.postMessage({ type: "error", error: String(err) });
    }
  }

  drainTypedLogs() {
    if (!this.module || typeof this.module.UTF8ToString !== "function") return;
    if (typeof this.module._skred_log_poll === "function" && this.logClsPtr && this.logLinePtr) {
      const lines = [];
      while (this.module._skred_log_poll(this.logClsPtr, this.logLinePtr, this.logLineSize) > 0) {
        const cls = this.module.HEAP32[this.logClsPtr >> 2] | 0;
        const text = this.module.UTF8ToString(this.logLinePtr);
        lines.push({ cls, text });
        if (lines.length >= 256) break;
      }
      if (lines.length > 0) {
        this.port.postMessage({ type: "log_lines", lines });
      }
      return;
    }
    if (typeof this.module._skred_log === "function") {
      const logPtr = this.module._skred_log();
      if (logPtr) {
        const text = this.module.UTF8ToString(logPtr);
        if (text && text.trim().length > 0) {
          this.port.postMessage({ type: "log", text: text.trim() });
        }
      }
    }
  }

  executeCommand(cmd) {
    if (!this.module || !cmd) return;
    try {
      this.module.stringToUTF8(cmd, this.cmdBufferPtr, this.cmdBufferSize);
      this.module._skred_command(this.cmdBufferPtr);
      this.drainTypedLogs();
    } catch (err) {
      console.error("[SkredWorklet] Command error:", err);
      this.port.postMessage({ type: "error", error: String(err) });
    }
  }

  process(inputs, outputs, parameters) {
    if (!this.ready || !this.module) {
      return true;
    }

    // Drain queued commands
    while (this.commandQueue.length > 0) {
      const item = this.commandQueue.shift();
      if (typeof item === "string") {
        this.executeCommand(item);
      } else if (item && item.type === "script") {
        this.writeScript(item.script, item.cmd);
      } else if (item && item.type === "file") {
        this.writeFile(item.path, item.data, item.cmd);
      }
    }

    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const outLeft = output[0];
    const outRight = output[1] || output[0];
    const frameCount = outLeft.length;
    const tapOutput = outputs && outputs.length > 1 ? outputs[1] : null;
    const tapOutLeft = tapOutput && tapOutput.length > 0 ? tapOutput[0] : null;
    const tapOutRight = tapOutput && tapOutput.length > 0 ? (tapOutput[1] || tapOutput[0]) : null;
    const wantCustomTap = !!(tapOutLeft && this.scopeTapSource !== 0 &&
      this.tapLeftPtr && this.tapRightPtr &&
      typeof this.module._skred_scope_tap_read === "function");

    const input = inputs && inputs[0];
    const hasInput = !!(input && input.length > 0 && input[0] && input[0].length >= frameCount &&
      this.inLeftPtr && this.inRightPtr &&
      typeof this.module._skred_process_stereo_with_input === "function");
    const inLeft = hasInput ? input[0] : null;
    const inRight = hasInput ? (input[1] || input[0]) : null;

    if (frameCount === 128) {
      if (hasInput) {
        const heapIn = this.module.HEAPF32;
        const inLIdx = this.inLeftPtr >> 2;
        const inRIdx = this.inRightPtr >> 2;
        for (let i = 0; i < 128; i++) {
          heapIn[inLIdx + i] = inLeft[i];
          heapIn[inRIdx + i] = inRight[i];
        }
        this.module._skred_process_stereo_with_input(this.leftPtr, this.rightPtr, this.inLeftPtr, this.inRightPtr, 128);
      } else {
        this.module._skred_process_stereo(this.leftPtr, this.rightPtr, 128);
      }
      const heap = this.module.HEAPF32;
      const leftIdx = this.leftPtr >> 2;
      const rightIdx = this.rightPtr >> 2;
      for (let i = 0; i < 128; i++) {
        outLeft[i] = heap[leftIdx + i];
        outRight[i] = heap[rightIdx + i];
      }
      if (tapOutLeft) {
        if (wantCustomTap) {
          this.module._skred_scope_tap_read(this.tapLeftPtr, this.tapRightPtr, 128);
          const tapLIdx = this.tapLeftPtr >> 2;
          const tapRIdx = this.tapRightPtr >> 2;
          for (let i = 0; i < 128; i++) {
            tapOutLeft[i] = heap[tapLIdx + i];
            tapOutRight[i] = heap[tapRIdx + i];
          }
        } else {
          for (let i = 0; i < 128; i++) {
            tapOutLeft[i] = outLeft[i];
            tapOutRight[i] = outRight[i];
          }
        }
      }
    } else {
      let offset = 0;
      while (offset < frameCount) {
        const chunk = Math.min(128, frameCount - offset);
        if (hasInput) {
          const heapIn = this.module.HEAPF32;
          const inLIdx = this.inLeftPtr >> 2;
          const inRIdx = this.inRightPtr >> 2;
          for (let i = 0; i < chunk; i++) {
            heapIn[inLIdx + i] = inLeft[offset + i];
            heapIn[inRIdx + i] = inRight[offset + i];
          }
          this.module._skred_process_stereo_with_input(this.leftPtr, this.rightPtr, this.inLeftPtr, this.inRightPtr, chunk);
        } else {
          this.module._skred_process_stereo(this.leftPtr, this.rightPtr, chunk);
        }
        const heap = this.module.HEAPF32;
        const leftIdx = this.leftPtr >> 2;
        const rightIdx = this.rightPtr >> 2;
        for (let i = 0; i < chunk; i++) {
          outLeft[offset + i] = heap[leftIdx + i];
          outRight[offset + i] = heap[rightIdx + i];
        }
        if (tapOutLeft) {
          if (wantCustomTap) {
            this.module._skred_scope_tap_read(this.tapLeftPtr, this.tapRightPtr, chunk);
            const tapLIdx = this.tapLeftPtr >> 2;
            const tapRIdx = this.tapRightPtr >> 2;
            for (let i = 0; i < chunk; i++) {
              tapOutLeft[offset + i] = heap[tapLIdx + i];
              tapOutRight[offset + i] = heap[tapRIdx + i];
            }
          } else {
            for (let i = 0; i < chunk; i++) {
              tapOutLeft[offset + i] = outLeft[offset + i];
              tapOutRight[offset + i] = outRight[offset + i];
            }
          }
        }
        offset += chunk;
      }
    }

    // Poll control / step events and dispatch to main thread
    if (this.eventsBuffer && typeof this.module._skred_control_event_poll === "function") {
      const count = this.module._skred_control_event_poll(this.eventsBuffer, MAX_EVENTS_BATCH);
      if (count > 0) {
        const events = [];
        if (!this.eventsDataView || this.eventsDataView.buffer !== this.module.HEAPU8.buffer) {
          this.eventsDataView = new DataView(this.module.HEAPU8.buffer, this.eventsBuffer, MAX_EVENTS_BATCH * EVENT_SIZE);
        }
        const view = this.eventsDataView;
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
        this.port.postMessage({ type: "events", events });
      }
    }

    return true;
  }
}

registerProcessor("skred-worklet-processor", SkredWorkletProcessor);
