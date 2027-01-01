/**
 * Flight-Recorder diagnostic logger for reverse playback sessions.
 *
 * Exports ONLY `.jsonl` (JSON Lines, 1 JSON object per line) via browser
 * download and exposes `window.__vscReverseRecorder` for DevTools & E2E suites.
 *
 * Invariants:
 *  - Zero overhead when idle (`recording === false` short-circuits in O(1) with
 *    zero allocations or serialization).
 *  - Bounded memory (50,000 entries max): evicts oldest low-priority entries
 *    (`telemetry_tick`, `mse_event`, `video_event`, `ui_event`) while preserving
 *    `session_header`, `anomaly`, `error`, `fsm_transition`, and `user_marker`.
 *  - Privacy-safe: never records key values typed inside editable elements.
 *  - Completely decoupled from the Worker / WebGL / Tier 1 lifecycle so Stop &
 *    Save works even after a Worker crash, WebGL loss, or Tier 2 fallback.
 */

export const MAX_RECORDER_ENTRIES = 50000;

const PRESERVED_CATS = new Set([
  'session_header',
  'anomaly',
  'error',
  'fsm_transition',
  'user_marker',
  'session_summary',
]);

const EVICTABLE_CATS = new Set(['telemetry_tick', 'mse_event', 'video_event', 'ui_event']);

export function isEditableElement(target) {
  if (!target || typeof target !== 'object') {
    return false;
  }
  const tag = String(target.tagName || target.nodeName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (target.isContentEditable) {
    return true;
  }
  const attr = target.getAttribute?.('contenteditable');
  return attr === '' || attr === 'true' || attr === 'plaintext-only';
}

function sanitizeFilenamePart(raw) {
  const cleaned = String(raw || 'page')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || 'page';
}

function formatFilenameTimestamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}` +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
  );
}

export function extractVideoIdOrHost(urlStr) {
  try {
    const u = new URL(urlStr);
    const v = u.searchParams.get('v');
    if (v) {
      return sanitizeFilenamePart(v);
    }
    return sanitizeFilenamePart(u.hostname || 'page');
  } catch {
    return 'page';
  }
}

export class FlightRecorder {
  constructor(options = {}) {
    this.maxEntries = Number.isFinite(options.maxEntries)
      ? Math.max(20, Math.floor(options.maxEntries))
      : MAX_RECORDER_ENTRIES;
    this.getSnapshot = typeof options.getSnapshot === 'function' ? options.getSnapshot : () => ({});
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;

    this.recording = false;
    this._entries = [];
    this._seq = 0;
    this._startWallMs = 0;
    this._startDate = null;
    this._droppedEvents = 0;
    this._countsByCategory = Object.create(null);
    this._anomalyCount = 0;
    this._invariantViolations = 0;
    this._peakJsHeapMB = 0;
    this._maxOpenVideoFrames = 0;
    this._maxOpenAudioData = 0;
    this._telemetryTimer = null;
    this._lastFilename = null;
    this._lastExportJsonl = null;
  }

  isRecording() {
    return this.recording;
  }

  getElapsedMs() {
    if (!this.recording) {
      return 0;
    }
    return Math.max(0, performance.now() - this._startWallMs);
  }

  getStats() {
    return {
      recording: this.recording,
      eventCount: this._entries.length,
      totalLogged: this._seq,
      droppedEvents: this._droppedEvents,
      elapsedMs: Number(this.getElapsedMs().toFixed(1)),
      anomalyCount: this._anomalyCount,
      invariantViolations: this._invariantViolations,
      peakJsHeapMB: Number(this._peakJsHeapMB.toFixed(2)),
      maxOpenVideoFrames: this._maxOpenVideoFrames,
      maxOpenAudioData: this._maxOpenAudioData,
      countsByCategory: { ...this._countsByCategory },
      lastFilename: this._lastFilename,
    };
  }

  start(headerMeta = {}) {
    if (this.recording) {
      return this.getStats();
    }
    this._entries = [];
    this._seq = 0;
    this._droppedEvents = 0;
    this._countsByCategory = Object.create(null);
    this._anomalyCount = 0;
    this._invariantViolations = 0;
    this._peakJsHeapMB = 0;
    this._maxOpenVideoFrames = 0;
    this._maxOpenAudioData = 0;
    this._startWallMs = performance.now();
    this._startDate = new Date();
    this._lastFilename = null;
    this._lastExportJsonl = null;
    this.recording = true;

    const snap = this._safeSnapshot();
    this._push('session_header', 'start', snap.epoch ?? 0, snap.state ?? 'IDLE_FORWARD', {
      extensionVersion: headerMeta.extensionVersion || snap.extensionVersion || '0.12.0',
      userAgent:
        headerMeta.userAgent || (typeof navigator !== 'undefined' ? navigator.userAgent : ''),
      url: headerMeta.url || (typeof location !== 'undefined' ? location.href : ''),
      videoId:
        headerMeta.videoId ||
        extractVideoIdOrHost(typeof location !== 'undefined' ? location.href : ''),
      viewport:
        typeof window !== 'undefined'
          ? { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 }
          : null,
      settings: headerMeta.settings || snap.settings || null,
      initialVideo: headerMeta.initialVideo || snap.video || null,
    });

    this._telemetryTimer = setInterval(() => this._recordTelemetryTick(), 500);
    this.onChange?.(this.getStats());
    return this.getStats();
  }

  stop({ download = true } = {}) {
    if (!this.recording) {
      return {
        filename: this._lastFilename,
        jsonl: this._lastExportJsonl || '',
        stats: this.getStats(),
      };
    }

    if (this._telemetryTimer !== null) {
      clearInterval(this._telemetryTimer);
      this._telemetryTimer = null;
    }

    const snap = this._safeSnapshot();
    this._updatePeaks(snap.telemetry);
    const durationMs = Number(this.getElapsedMs().toFixed(1));

    this._push('session_summary', 'stop', snap.epoch ?? 0, snap.state ?? 'IDLE_FORWARD', {
      durationMs,
      totalEvents: this._entries.length + 1,
      droppedEvents: this._droppedEvents,
      countsByCategory: { ...this._countsByCategory, session_summary: 1 },
      anomalyCount: this._anomalyCount,
      invariantViolations: this._invariantViolations,
      peakJsHeapMB: Number(this._peakJsHeapMB.toFixed(2)),
      maxOpenVideoFrames: this._maxOpenVideoFrames,
      maxOpenAudioData: this._maxOpenAudioData,
      finalState: snap.state ?? 'IDLE_FORWARD',
    });

    this.recording = false;

    const urlStr = typeof location !== 'undefined' ? location.href : '';
    const videoPart = extractVideoIdOrHost(urlStr);
    const filename = `vsc-reverse-log_${videoPart}_${formatFilenameTimestamp(this._startDate || new Date())}.jsonl`;
    const jsonl = this.exportJsonl();
    this._lastFilename = filename;
    this._lastExportJsonl = jsonl;

    if (download) {
      this._triggerDownload(filename, jsonl);
    }

    const stats = this.getStats();
    this.onChange?.(stats);
    return { filename, jsonl, stats };
  }

  /**
   * Zero-allocation O(1) short-circuit when idle.
   * @param {string} cat
   * @param {string} ev
   * @param {Object} [data]
   * @param {number} [epoch]
   * @param {string} [state]
   */
  log(cat, ev, data = {}, epoch = null, state = null) {
    if (!this.recording) {
      return;
    }
    let resolvedEpoch = epoch;
    let resolvedState = state;
    if (resolvedEpoch === null || resolvedState === null) {
      const snap = this._safeSnapshot();
      if (resolvedEpoch === null) {
        resolvedEpoch = snap.epoch ?? 0;
      }
      if (resolvedState === null) {
        resolvedState = snap.state ?? 'IDLE_FORWARD';
      }
    }
    this._push(cat, ev, resolvedEpoch, resolvedState, data);
  }

  mark(note = '') {
    if (!this.recording) {
      return false;
    }
    const snap = this._safeSnapshot();
    this._updatePeaks(snap.telemetry);
    this._push('user_marker', 'mark', snap.epoch ?? 0, snap.state ?? 'IDLE_FORWARD', {
      note: String(note || ''),
      fsm: {
        state: snap.state ?? 'IDLE_FORWARD',
        epoch: snap.epoch ?? 0,
        logicalSpeed: snap.logicalSpeed ?? 1,
        ptsSec: snap.ptsSec ?? 0,
        userPaused: Boolean(snap.userPaused),
        engineMutedNative: Boolean(snap.engineMutedNative),
        userMuted: Boolean(snap.userMuted),
        userVolume: snap.userVolume ?? 1,
      },
      video: snap.video || null,
      audio: snap.audio || null,
      telemetry: snap.telemetry || null,
    });
    this.onChange?.(this.getStats());
    return true;
  }

  exportJsonl() {
    if (this._entries.length === 0) {
      return this._lastExportJsonl || '';
    }
    const lines = new Array(this._entries.length);
    for (let i = 0; i < this._entries.length; i++) {
      lines[i] = JSON.stringify(this._entries[i]);
    }
    return `${lines.join('\n')}\n`;
  }

  destroy() {
    if (this._telemetryTimer !== null) {
      clearInterval(this._telemetryTimer);
      this._telemetryTimer = null;
    }
    this.recording = false;
  }

  _safeSnapshot() {
    try {
      return this.getSnapshot() || {};
    } catch {
      return {};
    }
  }

  _updatePeaks(telemetry) {
    if (typeof performance !== 'undefined' && performance.memory?.usedJSHeapSize) {
      const mb = performance.memory.usedJSHeapSize / (1024 * 1024);
      if (mb > this._peakJsHeapMB) {
        this._peakJsHeapMB = mb;
      }
    }
    if (telemetry) {
      const ov = Number(telemetry.openVideoFrames || 0);
      const oa = Number(telemetry.openAudioData || 0);
      if (ov > this._maxOpenVideoFrames) {
        this._maxOpenVideoFrames = ov;
      }
      if (oa > this._maxOpenAudioData) {
        this._maxOpenAudioData = oa;
      }
    }
  }

  _recordTelemetryTick() {
    if (!this.recording) {
      return;
    }
    const snap = this._safeSnapshot();
    const t = snap.telemetry || {};
    const v = snap.video || {};
    const a = snap.audio || {};
    const heapMB =
      typeof performance !== 'undefined' && performance.memory?.usedJSHeapSize
        ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2))
        : null;
    this._updatePeaks(t);
    this._push('telemetry_tick', 'tick', snap.epoch ?? 0, snap.state ?? 'IDLE_FORWARD', {
      fps: Number(t.fps || 0),
      ptsSec: Number((snap.ptsSec ?? t.ptsSec ?? 0).toFixed(3)),
      videoCurrentTime: Number((v.currentTime ?? 0).toFixed(3)),
      videoPaused: Boolean(v.paused),
      logicalSpeed: snap.logicalSpeed ?? t.speed ?? 1,
      tier: t.activeTier ?? 0,
      decodedRes: `${t.decodedWidth || 0}x${t.decodedHeight || 0}`,
      scale: Number(t.scaleFactor ?? 1),
      audioCtxState: a.ctxState || t.audioContextState || 'closed',
      gainValue: Number((a.gainValue ?? 0).toFixed(3)),
      audioQueueSec: Number((a.queuedSec ?? t.audioQueuedSec ?? 0).toFixed(3)),
      avDriftMs: Number((a.avDriftMs ?? 0).toFixed(1)),
      openVideoFrames: Number(t.openVideoFrames || 0),
      openAudioData: Number(t.openAudioData || 0),
      segStoreMB: Number(((t.compressedBytes || 0) / (1024 * 1024)).toFixed(2)),
      jsHeapMB: heapMB,
    });
  }

  _push(cat, ev, epoch, state, data) {
    this._seq += 1;
    const tMs = Number(Math.max(0, performance.now() - this._startWallMs).toFixed(1));
    const entry = {
      seq: this._seq,
      tMs,
      iso: new Date().toISOString(),
      cat,
      ev,
      epoch: Number.isFinite(epoch) ? epoch : 0,
      state: String(state || 'IDLE_FORWARD'),
      data: data ?? {},
    };

    this._countsByCategory[cat] = (this._countsByCategory[cat] || 0) + 1;
    if (cat === 'anomaly' || cat === 'error') {
      this._anomalyCount += 1;
      if (ev === 'invariant_violation') {
        this._invariantViolations += 1;
      }
    }

    if (this._entries.length >= this.maxEntries) {
      this._evictOne();
    }
    this._entries.push(entry);
  }

  _evictOne() {
    // Pass 1: drop oldest telemetry_tick / mse_event first.
    for (let i = 0; i < this._entries.length; i++) {
      const c = this._entries[i].cat;
      if (c === 'telemetry_tick' || c === 'mse_event') {
        this._entries.splice(i, 1);
        this._droppedEvents += 1;
        return;
      }
    }
    // Pass 2: drop oldest other evictable category.
    for (let i = 0; i < this._entries.length; i++) {
      if (EVICTABLE_CATS.has(this._entries[i].cat)) {
        this._entries.splice(i, 1);
        this._droppedEvents += 1;
        return;
      }
    }
    // Pass 3: drop oldest non-preserved entry.
    for (let i = 0; i < this._entries.length; i++) {
      if (!PRESERVED_CATS.has(this._entries[i].cat)) {
        this._entries.splice(i, 1);
        this._droppedEvents += 1;
        return;
      }
    }
    // Final fallback: keep index 0 (session_header) and drop index 1.
    if (this._entries.length > 1) {
      this._entries.splice(1, 1);
      this._droppedEvents += 1;
    }
  }

  _triggerDownload(filename, jsonl) {
    try {
      if (
        typeof Blob === 'undefined' ||
        typeof URL === 'undefined' ||
        typeof document === 'undefined'
      ) {
        return;
      }
      const blob = new Blob([jsonl], { type: 'application/x-ndjson;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      (document.body || document.documentElement)?.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }, 1000);
    } catch {
      // Never throw during download in restricted contexts
    }
  }
}

if (typeof window !== 'undefined') {
  window.VSC = window.VSC || {};
  window.VSC.FlightRecorder = FlightRecorder;
}
