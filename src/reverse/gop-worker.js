/**
 * Dedicated Web Worker: Ping-Pong GOP WebCodecs reverse playback engine.
 *
 * Uses `this._rate` (NOT `this.playbackRate`) to satisfy VSC's ESLint
 * single-write rule across src modules.
 *
 * Core guarantees:
 *   - Hardware surface pool guard: NEVER stores raw VideoFrame objects across a GOP.
 *     Increments `openVideoFrames` at callback entry inside try/finally and calls
 *     `frame.close()` immediately on stale generation, copy completion, or sync throw.
 *   - Serialized planar copy/downscale queue (zero scratch-buffer data race) while
 *     keeping `decodeQueueSize <= 8` so H.264/AV1 DPB reorder buffers never deadlock.
 *   - Double-buffered Ping-Pong GOP slots (slotA draining backward while slotB
 *     decodes GOP N-1 forward), sorted strictly by PTS for B-frame accuracy.
 *   - High-speed keyframe-only stepping when speed <= -4x.
 *   - ABR mid-stream codec/resolution reconfigure with clean decoder flush.
 *   - Reversed audio batch decoding (16 + 2 discarded preroll frames) with synthetic
 *     monotonic timestamps and f32-planar channel reversal (baby-video pattern).
 */

import { FALLBACK_REASONS, REVERSE_DEFAULTS } from './constants.js';
import { SegmentStore } from './segment-store.js';
import { Demuxer } from './demuxer.js';
import {
  Nv12BufferPool,
  computeTargetDimensions,
  isSupportedYuvFormat,
  normalizeColorMatrix,
  packFramePlanes,
} from './nv12-pool.js';
import { YuvRenderer } from './yuv-renderer.js';

export class ReverseWorkerEngine {
  constructor(io = {}) {
    this.postMain = io.postMain || (() => {});
    this.postControl = io.postControl || (() => {});
    this.VideoDecoderCtor = io.VideoDecoderCtor ?? globalThis.VideoDecoder;
    this.EncodedVideoChunkCtor = io.EncodedVideoChunkCtor ?? globalThis.EncodedVideoChunk;
    this.AudioDecoderCtor = io.AudioDecoderCtor ?? globalThis.AudioDecoder;
    this.EncodedAudioChunkCtor = io.EncodedAudioChunkCtor ?? globalThis.EncodedAudioChunk;
    this.createRenderer = io.createRenderer ?? ((canvas, opts) => new YuvRenderer(canvas, opts));

    this.demuxer = new Demuxer();
    this.store = new SegmentStore({
      maxCompressedBytes: REVERSE_DEFAULTS.compressedBudgetBytes,
      onDisposeInit: (init) => this.demuxer.disposeInit(init.initId),
    });
    this.pool = new Nv12BufferPool();

    this.memoryBudgetMB = REVERSE_DEFAULTS.softMemoryMB;
    this.qualityMode = 'native';
    this.audioEnabled = true;
    this.useMainAudio = io.useMainAudio ?? true;
    this.audioPort = null;
    this.audioEpoch = 0;
    this.seekEpoch = 0;
    this.audioSeq = 0;
    this.audioState = 'closed';
    this.audioAnchor = null;
    this.lastAudioAnchorAt = 0;
    this.audioQueuedSec = Infinity;
    this._audioStarvedSinceMs = 0;
    this.audioTrackCaptured = false;
    this.audioCodec = null;
    this.audioError = null;
    this.decodedAudioBlocks = 0;
    this.audioInitSupported = new Map();

    this.sourceId = null;
    this.renderer = null;
    this.internalCanvas = null;
    this._gpuBlitCanvas = null;
    this._gpuBlitCtx = null;
    this._gpuPresentCanvas = null;
    this._gpuPresentCtx = null;
    this.useGpuBitmapCache = false;
    this._gpuPathFailed = false;
    this.decodePath = 'sw-nv12';
    this.useBitmapTransfer = false;
    this.videoFit = 'contain';
    this.viewportW = 1280;
    this.viewportH = 720;
    this.dpr = 1;
    this.sourceWidth = 0;
    this.sourceHeight = 0;
    this.currentMatrix = 'bt709';

    this._rate = -1.0;
    this.paused = false;
    this.hidden = false;
    this.buffering = false;
    this.qualitySwitching = false;
    this.switchTargetInitId = null;
    this.hiddenCloseTimer = null;
    this.initialized = false;
    this.destroyed = false;

    this.videoDecoder = null;
    this.activeDecoderInitId = null;
    this.activeDecoderConfig = null;
    this.targetDims = null;
    this.scratchBuffer = null;

    this.audioDecoder = null;
    this.activeAudioInitId = null;
    this.audioDecoderSyntheticTs = 0;
    this.audioInitedSampleRate = 0;
    this.audioInitedChannels = 0;
    this.audioNextTargetUs = Infinity;
    this.audioDecoding = false;
    this._activeAudioBatchEpoch = 0;
    this._audioFirstBlockAfterFlush = true;
    this._lastAudioGopKey = null;
    this.audioMetaQueue = [];

    // Demuxed chunk caches
    this.videoChunksBySeg = new Map();
    this.audioChunksBySeg = new Map();
    this.demuxQueue = Promise.resolve();
    this.demuxPendingCount = 0;
    this.gops = [];
    this.videoEos = false;
    this.historyExhausted = false;
    this.seekableStartSec = 0;
    this._pendingSeekTargetSec = null;

    // Ping-pong GOP slots
    this.activeSlot = null; // { gopId, initId, frames: [], segSeqs: [] }
    this.standbySlot = null;
    this.activeFrameIdx = -1;
    this.standbyDecoding = false;
    this.activeDecoding = false;

    // Hardware surface & copy tracking
    this.generation = 0;
    this.openVideoFrames = 0;
    this.openAudioData = 0;
    this.closedVideoFrames = 0;
    this._frameWaiters = [];
    this.drops = 0;
    this.stalls = 0;
    this.lastPresentedAt = 0;
    this.presentedCount = 0;
    this.tickCount = 0;
    this.totalCopyMs = 0;
    this.copyCount = 0;
    this.totalRenderMs = 0;
    this.renderCount = 0;
    this.lastTickAt = 0;
    this.maxTickGapMs = 0;
    this.fpsWindowStart = 0;
    this.fpsWindowFrames = 0;
    this.measuredFps = 0;
    this.lastTelemetryAt = 0;
    this.currentCodec = null;
    this.fallbackEmitted = false;

    // Presentation clock
    this.basePtsSec = 0;
    this.baseWallMs = 0;
    this.playheadSec = 0;
    this._yieldChannel = null;
    this._yieldWaiters = [];
  }

  _macroYield() {
    if (typeof MessageChannel === 'undefined') {
      return Promise.resolve();
    }
    if (!this._yieldChannel) {
      this._yieldChannel = new MessageChannel();
      this._yieldChannel.port1.onmessage = () => {
        const waiters = this._yieldWaiters;
        this._yieldWaiters = [];
        for (const w of waiters) {
          w();
        }
      };
      this._yieldChannel.port1.start?.();
    }
    return new Promise((resolve) => {
      this._yieldWaiters.push(resolve);
      if (this._yieldWaiters.length === 1) {
        this._yieldChannel.port2.postMessage(0);
      }
    });
  }

  configureBootstrap({ memoryBudgetMB, audioEnabled, audioPort, qualityMode }) {
    if (Number.isFinite(memoryBudgetMB)) {
      this.memoryBudgetMB = Math.min(
        REVERSE_DEFAULTS.maxMemoryMB,
        Math.max(REVERSE_DEFAULTS.minMemoryMB, Math.round(memoryBudgetMB))
      );
    }
    if (qualityMode === 'saver' || qualityMode === 'native') {
      this.qualityMode = qualityMode;
    }
    this.audioEnabled = Boolean(audioEnabled);
    if (audioPort) {
      this.attachAudioPort(audioPort);
    }
  }

  attachAudioPort(port) {
    if (this.audioPort) {
      try {
        this.audioPort.close();
      } catch {
        // ignore
      }
    }
    this.audioPort = port;
    this.useMainAudio = false;
    port.onmessage = (e) => {
      const msg = e.data;
      if (msg && msg.type === 'status' && msg.epoch === this.audioEpoch) {
        this.audioAnchor = {
          mediaTimeSec: msg.mediaTimeUs / 1e6,
          contextTime: msg.contextTime,
          effectiveRate: msg.effectiveRate,
          starved: msg.starved,
        };
        this.lastAudioAnchorAt = performance.now();
      }
    };
    port.start?.();
    this._flushAudioWorklet(this.playheadSec * 1e6);
    this._setAudioWorkletRate(this._audioActive() ? this._rate : 0);
  }

  setAudioState(state) {
    this.audioState = state;
  }

  _setBuffering(active) {
    const next = Boolean(active);
    if (this.buffering !== next) {
      this.buffering = next;
      if (this.initialized) {
        this.audioNextTargetUs = this.playheadSec * 1e6;
        this._flushAudioWorklet(this.audioNextTargetUs);
      }
      this.postMain({ type: 'buffering', buffering: next, ptsSec: this.playheadSec });
    }
  }

  _audioActive() {
    return (
      this.audioEnabled &&
      !this.paused &&
      !this.hidden &&
      !this.buffering &&
      !this.qualitySwitching &&
      this._rate <= REVERSE_DEFAULTS.audioMaxSpeed &&
      this._rate >= REVERSE_DEFAULTS.audioMinSpeed
    );
  }

  _flushAudioWorklet(mediaTimeUs) {
    this.audioEpoch += 1;
    this.audioSeq = 0;
    this.audioAnchor = null;
    this.audioQueuedSec = 0;
    this._audioStarvedSinceMs = 0;
    this._audioFirstBlockAfterFlush = true;
    this._lastAudioGopKey = null;
    if (this.audioPort) {
      this.audioPort.postMessage({
        type: 'flush',
        epoch: this.audioEpoch,
        seekEpoch: this.seekEpoch,
        mediaTimeUs: Math.max(0, Math.round(mediaTimeUs)),
      });
    } else {
      this.postMain({
        type: 'audio-flush',
        epoch: this.audioEpoch,
        seekEpoch: this.seekEpoch,
        mediaTimeUs: Math.max(0, Math.round(mediaTimeUs)),
      });
    }
  }

  _setAudioWorkletRate(rate) {
    this.audioPort?.postMessage({
      type: 'rate',
      epoch: this.audioEpoch,
      rate,
    });
  }

  handleSetAudioEnabled(enabled) {
    this.audioEnabled = Boolean(enabled);
    if (!this.audioEnabled) {
      this._flushAudioWorklet(this.playheadSec * 1e6);
      this._setAudioWorkletRate(0);
    } else {
      this.audioNextTargetUs = this.playheadSec * 1e6;
      this._flushAudioWorklet(this.audioNextTargetUs);
      this._setAudioWorkletRate(this._audioActive() ? this._rate : 0);
      if (this.initialized && this._audioActive()) {
        this._pumpAudioBatch().catch(() => {});
      }
    }
  }

  handleAudioAnchor(msg) {
    if (!msg || (Number.isFinite(msg.epoch) && msg.epoch !== this.audioEpoch)) {
      return;
    }
    if (Number.isFinite(msg.audioQueuedSec)) {
      this.audioQueuedSec = Math.max(0, msg.audioQueuedSec);
    } else if (msg.starved) {
      this.audioQueuedSec = 0;
    }
    if (Number.isFinite(msg.mediaTimeSec) && !msg.starved) {
      this.audioAnchor = {
        mediaTimeSec: msg.mediaTimeSec,
        contextTime: msg.contextTime || 0,
        effectiveRate: msg.effectiveRate ?? this._rate,
        starved: false,
      };
      this.lastAudioAnchorAt = performance.now();
    } else if (msg.starved) {
      this.audioAnchor = null;
    }
  }

  handleHistoryExhausted() {
    this.historyExhausted = true;
  }

  handleChangeType(msg) {
    if (this.destroyed || !msg?.trackId) {
      return;
    }
    this.store.changeTrackType(msg.trackId, msg.mimeType);
  }

  handleRegisterTrack(msg) {
    this.store.registerTrack(msg);
  }

  handleAppend(msg) {
    if (this.destroyed) {
      return;
    }
    const emitted = this.store.appendSegment(msg);
    for (const seg of emitted) {
      if (seg.isInitMarker) {
        if (seg.kind === 'video' && this.initialized && seg.initId !== this.activeDecoderInitId) {
          this._beginQualitySwitch(seg.initId);
        } else if (seg.kind === 'audio' && seg.initId !== this.activeAudioInitId) {
          this.activeAudioInitId = null;
          this.audioNextTargetUs = this.playheadSec * 1e6;
          this._flushAudioWorklet(this.audioNextTargetUs);
        }
        continue;
      }
      this.demuxPendingCount += 1;
      this.demuxQueue = this.demuxQueue
        .then(() => this._demuxOne(seg))
        .catch(() => {})
        .finally(() => {
          this.demuxPendingCount = Math.max(0, this.demuxPendingCount - 1);
        });
    }
  }

  handleSbAbort(msg) {
    if (this.destroyed || !msg?.trackId) {
      return;
    }
    this.store.discardPending(msg.trackId);
  }

  handleSbRemove(msg) {
    if (this.destroyed || msg?.kind !== 'video' || !this.initialized) {
      return;
    }
    // Wide SourceBuffer.remove() commonly precedes a quality switch. Pause clock
    // progression cleanly without destroying Worker or erasing our reverse history.
    const span = (msg.end ?? 0) - (msg.start ?? 0);
    if (span >= 1.0 && msg.start <= this.playheadSec && msg.end >= this.playheadSec) {
      this._setBuffering(true);
      this.basePtsSec = this.playheadSec;
      this.baseWallMs = performance.now();
    }
  }

  handleTrackRemoved(msg) {
    if (this.destroyed || !msg?.trackId) {
      return;
    }
    this.store.removeTrack(msg.trackId);
    for (const key of [...this.videoChunksBySeg.keys()]) {
      if (!this.store.segments.has(key)) {
        this.videoChunksBySeg.delete(key);
      }
    }
    for (const key of [...this.audioChunksBySeg.keys()]) {
      if (!this.store.segments.has(key)) {
        this.audioChunksBySeg.delete(key);
      }
    }
    if (msg.kind === 'video' && this.initialized) {
      this.generation += 1;
      this._releaseSlot(this.activeSlot);
      this._releaseSlot(this.standbySlot);
      this.activeSlot = null;
      this.standbySlot = null;
      this.activeFrameIdx = -1;
      this._rebuildGops();
      this._setBuffering(true);
    }
  }

  _beginQualitySwitch(nextInitId) {
    this.qualitySwitching = true;
    this.switchTargetInitId = nextInitId;
    this.generation += 1;
    this._notifyFrameWaiters();
    this._releaseSlot(this.activeSlot);
    this._releaseSlot(this.standbySlot);
    this.activeSlot = null;
    this.standbySlot = null;
    this.activeFrameIdx = -1;
    this.activeDecoding = false;
    this.standbyDecoding = false;
    // Close old decoder without awaiting flush(), which can deadlock after an aborted switch.
    if (this.videoDecoder && this.videoDecoder.state !== 'closed') {
      try {
        this.videoDecoder.close();
      } catch {
        // ignore
      }
    }
    this.videoDecoder = null;
    this.activeDecoderInitId = null;
    this.activeDecoderConfig = null;
    this._flushAudioWorklet(this.playheadSec * 1e6);
    this._setBuffering(true);
    this.postMain({
      type: 'quality-switch-start',
      initId: nextInitId,
      ptsSec: this.playheadSec,
    });
  }

  handlePauseForSwitch() {
    this.qualitySwitching = true;
    this._setBuffering(true);
    this.basePtsSec = this.playheadSec;
    this.baseWallMs = performance.now();
    this._flushAudioWorklet(this.playheadSec * 1e6);
  }

  handleResumeAfterSwitch() {
    this.qualitySwitching = false;
    this.switchTargetInitId = null;
    this.basePtsSec = this.playheadSec;
    this.baseWallMs = performance.now();
    if (this.initialized && !this.activeSlot && !this.activeDecoding && this.gops.length > 0) {
      this._startFromPlayhead(this.playheadSec, { fromQualitySwitch: true });
    } else if (this.activeSlot) {
      this._setBuffering(false);
    }
  }

  handleEos(msg) {
    if (!this.sourceId || msg.sourceId === this.sourceId) {
      this.videoEos = true;
    }
  }

  handleDrm(msg) {
    if (!this.sourceId || msg.sourceId === this.sourceId) {
      this._emitFallback(FALLBACK_REASONS.DRM);
    }
  }

  async _demuxOne(seg) {
    if (this.destroyed || this.fallbackEmitted) {
      return;
    }
    const initEntry = this.store.getInitEntry(seg.initId);
    if (!initEntry) {
      return;
    }
    const hasSeparateAudio =
      seg.kind === 'video' &&
      this.sourceId &&
      this.store.getSegmentsForTrack(this.sourceId, 'audio').length > 0;
    const res = await this.demuxer.demuxSegment({
      initId: seg.initId,
      segSeq: seg.segSeq,
      kind: seg.kind,
      format: seg.format,
      initBytes: initEntry.bytes,
      bytes: seg.bytes,
      timestampOffset: seg.timestampOffset,
      mode: seg.mode,
      includeEmbeddedAudio: seg.kind === 'video' && !hasSeparateAudio,
    });
    if (this.destroyed || this.fallbackEmitted || !this.store.segments.has(seg.segSeq)) {
      return;
    }
    if (!res.ok) {
      if (seg.kind === 'video' && res.reason === FALLBACK_REASONS.DRM) {
        this._emitFallback(FALLBACK_REASONS.DRM);
      }
      return;
    }

    this.store.setSegmentRange(seg.segSeq, res.startSec, res.endSec);
    if (seg.kind === 'video') {
      this.videoChunksBySeg.set(seg.segSeq, res.chunks);
      if (res.embeddedAudioChunks?.length) {
        const separateAudioNow =
          this.sourceId && this.store.getSegmentsForTrack(this.sourceId, 'audio').length > 0;
        if (!separateAudioNow) {
          this.audioChunksBySeg.set(seg.segSeq, res.embeddedAudioChunks);
          this.audioTrackCaptured = true;
          if (res.audioConfig?.codec) {
            this.audioCodec = res.audioConfig.codec;
          }
          if (this.initialized && this._audioActive() && !this.audioDecoding) {
            this._pumpAudioBatch().catch(() => {});
          }
        }
      }
      this._rebuildGops();
      if (this.initialized) {
        if (this.qualitySwitching) {
          const matchesTarget =
            !this.switchTargetInitId || this.gops.some((g) => g.initId === this.switchTargetInitId);
          if (matchesTarget && !this.activeDecoding && this.gops.length > 0) {
            this._startFromPlayhead(this.playheadSec, { fromQualitySwitch: true });
          }
        } else if (
          this._pendingSeekTargetSec !== null &&
          !this.activeDecoding &&
          this._isTimeCoveredByVideo(this._pendingSeekTargetSec)
        ) {
          const target = this._pendingSeekTargetSec;
          this._pendingSeekTargetSec = null;
          this._startFromPlayhead(target);
        } else if (!this.activeSlot && !this.activeDecoding) {
          this._startFromPlayhead(this.playheadSec);
        } else if (this.activeSlot && !this.standbySlot && !this.standbyDecoding) {
          // Wake stalled ping-pong prefetch as soon as earlier network segments arrive!
          const curIdx = this._findActiveGopIndex();
          if (curIdx > 0 && !this._hasGapBetweenGops(this.gops[curIdx - 1], this.gops[curIdx])) {
            this._prefetchPreviousGop(curIdx - 1, this.generation);
          }
        }
      }
    } else if (seg.kind === 'audio') {
      this.audioChunksBySeg.set(seg.segSeq, res.chunks);
      this.audioTrackCaptured = true;
      if (res.audioConfig?.codec) {
        this.audioCodec = res.audioConfig.codec;
      }
      if (this.initialized && this._audioActive() && !this.audioDecoding) {
        this._pumpAudioBatch().catch(() => {});
      }
    }

    this.store.evictToBudget(this.playheadSec);
    // Prune chunk maps for evicted segments
    for (const key of [...this.videoChunksBySeg.keys()]) {
      if (!this.store.segments.has(key)) {
        this.videoChunksBySeg.delete(key);
      }
    }
    for (const key of [...this.audioChunksBySeg.keys()]) {
      if (!this.store.segments.has(key)) {
        this.audioChunksBySeg.delete(key);
      }
    }
  }

  _findActiveGopIndex() {
    if (!this.activeSlot || this.gops.length === 0) {
      return -1;
    }
    const exact = this.gops.findIndex((g) => g.gopId === this.activeSlot.gopId);
    if (exact >= 0) {
      return exact;
    }
    const firstTs = this.activeSlot.frames?.[0]?.timestampUs;
    if (Number.isFinite(firstTs)) {
      const byPts = this.gops.findIndex(
        (g) => g.initId === this.activeSlot.initId && Math.abs(g.startPtsUs - firstTs) <= 50000
      );
      if (byPts >= 0) {
        return byPts;
      }
    }
    return -1;
  }

  _hasGapBetweenGops(prevGop, curGop) {
    if (!prevGop || !curGop) {
      return false;
    }
    return curGop.startPtsUs - prevGop.endPtsUs > 250000;
  }

  _rebuildGops() {
    if (!this.sourceId) {
      return;
    }
    const videoSegs = this.store.getSegmentsForTrack(this.sourceId, 'video');
    const allChunks = [];
    for (const seg of videoSegs) {
      const list = this.videoChunksBySeg.get(seg.segSeq);
      if (list) {
        for (let i = 0; i < list.length; i++) {
          allChunks.push(list[i]);
        }
      }
    }
    this.gops = this.demuxer.buildGops(allChunks);
  }

  async handleInit({
    sourceId,
    startTimeSec,
    speed,
    canvas,
    viewportW,
    viewportH,
    dpr,
    videoFit,
    seekEpoch,
  }) {
    if (Number.isFinite(seekEpoch)) {
      this.seekEpoch = seekEpoch;
    }
    this.sourceId = sourceId;
    this.playheadSec = Math.max(0, startTimeSec || 0);
    this.basePtsSec = this.playheadSec;
    this.baseWallMs = performance.now();
    this._rate = speed < 0 ? speed : -1.0;
    this.viewportW = viewportW || 1280;
    this.viewportH = viewportH || 720;
    this.dpr = dpr || 1;
    this.videoFit = videoFit || 'contain';
    this.initialized = true;
    this.paused = false;
    this.fallbackEmitted = false;
    this.historyExhausted = false;

    if (typeof this.VideoDecoderCtor !== 'function') {
      this._emitFallback(FALLBACK_REASONS.UNSUPPORTED_CODEC);
      return;
    }

    const initW = Math.max(1, Math.round(this.viewportW * this.dpr));
    const initH = Math.max(1, Math.round(this.viewportH * this.dpr));
    if (canvas) {
      this.internalCanvas = canvas;
      this.useBitmapTransfer = false;
    } else if (typeof OffscreenCanvas !== 'undefined') {
      // Create the WebGL2 OffscreenCanvas inside the Worker's own origin so we
      // never transfer a cross-origin page OffscreenCanvas into an extension
      // iframe Worker (which deadlocks Chromium's compositor/Mojo bridge).
      this.internalCanvas = new OffscreenCanvas(initW, initH);
      this.useBitmapTransfer = true;
    }

    if (this.internalCanvas) {
      this.renderer = this.createRenderer(this.internalCanvas, {
        onContextLost: () => this._emitFallback(FALLBACK_REASONS.WEBGL_CONTEXT_LOST),
        restoreTimeoutMs: REVERSE_DEFAULTS.webglRestoreTimeoutMs,
        forBitmapTransfer: this.useBitmapTransfer,
      });
      if (!this.renderer.init()) {
        this.renderer.destroy?.();
        this.renderer = null;
        this._emitFallback(FALLBACK_REASONS.WEBGL_UNAVAILABLE);
        return;
      }
      this.renderer.resize(this.viewportW, this.viewportH, this.dpr);
    }

    // Wait for queued pre-handshake segments to finish demuxing
    await this.demuxQueue;
    if (this.destroyed || this.fallbackEmitted) {
      return;
    }
    this._rebuildGops();

    if (this.gops.length === 0) {
      this._emitFallback(FALLBACK_REASONS.NO_PARSEABLE_SEGMENT);
      return;
    }

    await this._startFromPlayhead(this.playheadSec, { fromEntry: true });
  }

  _isTimeCoveredByVideo(timeSec) {
    if (!this.sourceId || !Number.isFinite(timeSec)) {
      return false;
    }
    const segs = this.store.getSegmentsForTrack(this.sourceId, 'video');
    for (const s of segs) {
      if (
        Number.isFinite(s.startSec) &&
        Number.isFinite(s.endSec) &&
        timeSec >= s.startSec - 0.15 &&
        timeSec <= s.endSec + 0.15
      ) {
        return true;
      }
    }
    return false;
  }

  async _startFromPlayhead(targetSec, { fromQualitySwitch = false, fromEntry = false } = {}) {
    if (this.destroyed || this.fallbackEmitted || this.gops.length === 0) {
      return;
    }
    this.generation += 1;
    const myGen = this.generation;
    this._releaseSlot(this.activeSlot);
    this._releaseSlot(this.standbySlot);
    this.activeSlot = null;
    this.standbySlot = null;
    this.activeFrameIdx = -1;

    const targetUs = targetSec * 1e6;
    let gopIdx = this._findGopIndexForPts(targetUs);
    if (gopIdx < 0) {
      gopIdx = this.gops.length - 1;
    }

    const gop = this.gops[gopIdx];
    this.activeDecoding = true;
    // On positive -> negative entry, decode only [keyframe..currentPts + 250ms]
    // (preserving B-frame reorder margin) to eliminate multi-second entry stalls.
    const maxTsUs =
      fromEntry && gop.chunks.length > 24 && targetUs < gop.endPtsUs - 500000
        ? targetUs + 250000
        : null;
    const slot = await this._decodeGop(gop, myGen, { maxTimestampUs: maxTsUs });
    this.activeDecoding = false;

    if (myGen !== this.generation || this.destroyed || this.fallbackEmitted) {
      this._releaseSlot(slot);
      return;
    }
    if (!slot || slot.frames.length === 0) {
      this._emitFallback(FALLBACK_REASONS.DECODER_ERROR);
      return;
    }

    this.activeSlot = slot;
    this.qualitySwitching = false;
    this.switchTargetInitId = null;
    this._setBuffering(false);
    // Choose highest frame with timestampUs <= targetUs
    let idx = slot.frames.length - 1;
    while (idx > 0 && slot.frames[idx].timestampUs > targetUs + 5000) {
      idx -= 1;
    }
    this.activeFrameIdx = idx;

    const firstFrame = slot.frames[idx];
    if (this.paused) {
      return;
    }
    this.playheadSec = firstFrame.timestampUs / 1e6;
    this.basePtsSec = this.playheadSec;
    this.baseWallMs = performance.now();
    this.fpsWindowStart = this.baseWallMs;
    this.fpsWindowFrames = 0;

    this._presentFrame(firstFrame);
    this._recordPresentation();

    this.postMain({
      type: fromQualitySwitch ? 'quality-switch-ready' : 'ready',
      ptsSec: this.playheadSec,
      seekEpoch: this.seekEpoch,
      codec: this.currentCodec,
      width: firstFrame.width,
      height: firstFrame.height,
      decodedWidth: firstFrame.width,
      decodedHeight: firstFrame.height,
      sourceWidth: this.sourceWidth || firstFrame.width,
      sourceHeight: this.sourceHeight || firstFrame.height,
      colorMatrix: firstFrame.matrix || this.currentMatrix,
      decodePath: this.decodePath,
      scaleFactor: this.targetDims?.scale ?? 1,
    });

    // Reset audio from new playhead (re-anchor to GOP end margin so audio starts promptly)
    this.audioNextTargetUs = Math.max(0, firstFrame.timestampUs);
    this._flushAudioWorklet(this.audioNextTargetUs);
    this._setAudioWorkletRate(this._audioActive() ? this._rate : 0);
    if (this._audioActive()) {
      this._pumpAudioBatch().catch(() => {});
    }

    // Begin prefetching GOP N-1 immediately into standbySlot (unless separated by an unbuffered hole)
    const activeIdx = this._findActiveGopIndex();
    if (activeIdx > 0 && !this._hasGapBetweenGops(this.gops[activeIdx - 1], this.gops[activeIdx])) {
      this._prefetchPreviousGop(activeIdx - 1, myGen);
    }
    this._maybeRequestHistory();
  }

  _findGopIndexForPts(ptsUs) {
    for (let i = this.gops.length - 1; i >= 0; i--) {
      const g = this.gops[i];
      if (g.startPtsUs <= ptsUs && ptsUs <= g.endPtsUs + 50000) {
        return i;
      }
    }
    for (let i = this.gops.length - 1; i >= 0; i--) {
      if (this.gops[i].startPtsUs <= ptsUs) {
        return i;
      }
    }
    return this.gops.length > 0 ? 0 : -1;
  }

  async _prefetchPreviousGop(prevIdx, myGen) {
    if (
      this.standbyDecoding ||
      this.standbySlot ||
      prevIdx < 0 ||
      prevIdx >= this.gops.length ||
      this.destroyed ||
      this.fallbackEmitted
    ) {
      return;
    }
    const prevGop = this.gops[prevIdx];
    const curGop = this.gops[prevIdx + 1];
    if (curGop && this._hasGapBetweenGops(prevGop, curGop)) {
      return;
    }
    this.standbyDecoding = true;
    try {
      const slot = await this._decodeGop(prevGop, myGen);
      if (myGen !== this.generation || this.destroyed || this.fallbackEmitted) {
        this._releaseSlot(slot);
        return;
      }
      this.standbySlot = slot;
      if (this.buffering && !this.qualitySwitching && slot?.frames?.length > 0) {
        this._setBuffering(false);
        this.basePtsSec = this.playheadSec;
        this.baseWallMs = performance.now();
      }
    } finally {
      this.standbyDecoding = false;
    }
  }

  async _ensureVideoDecoder(initId, gopFrameCount, myGen = this.generation) {
    const initEntry = this.demuxer.initCache.get(initId);
    const config = initEntry?.videoConfig;
    if (!config) {
      this._emitFallback(FALLBACK_REASONS.NO_INIT_SEGMENT);
      return null;
    }

    const srcW = config.codedWidth || this.viewportW;
    const srcH = config.codedHeight || this.viewportH;
    this.sourceWidth = srcW;
    this.sourceHeight = srcH;

    // Adaptive compressed replay ring buffer: 48 MiB for <=1080p, 160 MiB for >1080p/4K
    this.store.maxCompressedBytes =
      srcH > 1080
        ? REVERSE_DEFAULTS.compressedBudgetBytes4K
        : Math.max(
            REVERSE_DEFAULTS.compressedBudgetBytes1080p,
            Math.min(this.store.maxCompressedBytes, REVERSE_DEFAULTS.compressedBudgetBytes)
          );

    const softCapBytes = this.memoryBudgetMB * 1024 * 1024;
    const hardCapBytes = Math.min(
      REVERSE_DEFAULTS.maxMemoryMB * 1024 * 1024,
      Math.round(softCapBytes * 2)
    );
    const dims = computeTargetDimensions(
      srcW,
      srcH,
      gopFrameCount,
      this.viewportW,
      this.viewportH,
      this.dpr,
      softCapBytes,
      hardCapBytes,
      this.qualityMode
    );
    if (!dims.ok) {
      this._emitFallback(dims.reason);
      return null;
    }
    this.targetDims = dims;

    if (
      this.videoDecoder &&
      this.videoDecoder.state === 'configured' &&
      this.activeDecoderInitId === initId
    ) {
      return this.videoDecoder;
    }

    const wantsGpuZeroReadback =
      this.qualityMode === 'native' &&
      srcH > 1080 &&
      this.useBitmapTransfer &&
      Boolean(this.renderer) &&
      !this.renderer.isSoftwareGl &&
      !this._gpuPathFailed &&
      typeof OffscreenCanvas !== 'undefined';

    let chosenConfig = config;
    let nextUseGpuCache = false;
    if (typeof this.VideoDecoderCtor.isConfigSupported === 'function') {
      if (wantsGpuZeroReadback) {
        const hwCandidate = { ...config, hardwareAcceleration: 'prefer-hardware' };
        const hwSupport = await this.VideoDecoderCtor.isConfigSupported(hwCandidate);
        if (this.destroyed || this.fallbackEmitted || myGen !== this.generation) {
          return null;
        }
        if (hwSupport?.supported) {
          chosenConfig = hwCandidate;
          nextUseGpuCache = true;
        }
      }
      if (!nextUseGpuCache) {
        // Software WebCodecs decode for CPU NV12 GOP caching avoids expensive
        // GPU->CPU D3D11VA/VideoToolbox readbacks on copyTo().
        const swCandidate = { ...config, hardwareAcceleration: 'prefer-software' };
        const swSupport = await this.VideoDecoderCtor.isConfigSupported(swCandidate);
        if (this.destroyed || this.fallbackEmitted || myGen !== this.generation) {
          return null;
        }
        if (swSupport?.supported) {
          chosenConfig = swCandidate;
        } else {
          const support = await this.VideoDecoderCtor.isConfigSupported(config);
          if (this.destroyed || this.fallbackEmitted || myGen !== this.generation) {
            return null;
          }
          if (!support?.supported) {
            this._emitFallback(FALLBACK_REASONS.UNSUPPORTED_CODEC);
            return null;
          }
        }
      }
    }

    this.useGpuBitmapCache = nextUseGpuCache;
    this.decodePath = nextUseGpuCache ? 'gpu-zero-readback' : 'sw-nv12';

    if (this.videoDecoder && this.videoDecoder.state !== 'closed') {
      if (!this.qualitySwitching) {
        try {
          await this.videoDecoder.flush();
        } catch {
          // ignore abort during reconfigure
        }
        if (this.destroyed || this.fallbackEmitted || myGen !== this.generation) {
          return null;
        }
      }
      try {
        this.videoDecoder.close();
      } catch {
        // ignore already closed
      }
    }

    this.activeDecoderInitId = initId;
    this.activeDecoderConfig = chosenConfig;
    this.currentCodec = chosenConfig.codec;

    const decoder = new this.VideoDecoderCtor({
      output: (frame) => this._onDecoderOutput(frame),
      error: () => {
        if (this.videoDecoder === decoder && !this.destroyed) {
          this._emitFallback(FALLBACK_REASONS.DECODER_ERROR);
        }
      },
    });
    decoder.configure(chosenConfig);
    this.videoDecoder = decoder;
    return decoder;
  }

  _notifyFrameWaiters() {
    if (this._frameWaiters.length === 0) {
      return;
    }
    const waiters = this._frameWaiters;
    this._frameWaiters = [];
    for (const wake of waiters) {
      wake();
    }
  }

  _waitForDecoderSlot(decoder, myGen) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) {
          return;
        }
        done = true;
        if (decoder && typeof decoder.removeEventListener === 'function') {
          decoder.removeEventListener('dequeue', finish);
        }
        resolve();
      };
      if (decoder && typeof decoder.addEventListener === 'function') {
        decoder.addEventListener('dequeue', finish, { once: true });
      }
      this._frameWaiters.push(finish);
      // Safety net if dequeue fires before listener attachment or mock omits events
      if (
        myGen !== this.generation ||
        this.destroyed ||
        this.fallbackEmitted ||
        (decoder.decodeQueueSize <= REVERSE_DEFAULTS.maxDecodeQueueSize && this.openVideoFrames < 6)
      ) {
        finish();
      } else if (!decoder || typeof decoder.addEventListener !== 'function') {
        setTimeout(finish, 4);
      }
    });
  }

  _isTightLayout(layouts, format, w, h) {
    if (!Array.isArray(layouts)) {
      return false;
    }
    const ySize = w * h;
    if (format === 'NV12') {
      return (
        layouts.length === 2 &&
        layouts[0].offset === 0 &&
        layouts[0].stride === w &&
        layouts[1].offset === ySize &&
        layouts[1].stride === w
      );
    }
    if (format === 'I420') {
      const cw = w >> 1;
      const ch = h >> 1;
      return (
        layouts.length === 3 &&
        layouts[0].offset === 0 &&
        layouts[0].stride === w &&
        layouts[1].offset === ySize &&
        layouts[1].stride === cw &&
        layouts[2].offset === ySize + cw * ch &&
        layouts[2].stride === cw
      );
    }
    return false;
  }

  _onDecoderOutput(frame) {
    this.openVideoFrames += 1;
    const activeCtx = this._activeDecodeContext;
    if (!activeCtx || activeCtx.gen !== this.generation || this.destroyed || this.fallbackEmitted) {
      try {
        frame.close();
      } finally {
        this.openVideoFrames -= 1;
        this.closedVideoFrames += 1;
        this._notifyFrameWaiters();
      }
      return;
    }

    const rect = frame.visibleRect
      ? {
          x: Math.floor(frame.visibleRect.x / 2) * 2,
          y: Math.floor(frame.visibleRect.y / 2) * 2,
          width: Math.max(2, Math.floor(frame.visibleRect.width / 2) * 2),
          height: Math.max(2, Math.floor(frame.visibleRect.height / 2) * 2),
        }
      : {
          x: 0,
          y: 0,
          width: Math.max(2, Math.floor(frame.codedWidth / 2) * 2),
          height: Math.max(2, Math.floor(frame.codedHeight / 2) * 2),
        };

    const dstW = activeCtx.targetW;
    const dstH = activeCtx.targetH;
    const tsUs = frame.timestamp;
    const durUs = frame.duration || 33333;
    const matrix = normalizeColorMatrix(frame.colorSpace?.matrix, rect.height);
    const fullRange = Boolean(frame.colorSpace?.fullRange);
    this.currentMatrix = matrix;

    // Zero-readback GPU path for 2K/4K: blit VideoFrame on-GPU straight into an
    // owned ImageBitmap and close VideoFrame synchronously so Chrome's ~10-surface
    // hardware decoder pool never stalls.
    if (this.useGpuBitmapCache && !this._gpuPathFailed && typeof OffscreenCanvas !== 'undefined') {
      try {
        if (
          !this._gpuBlitCanvas ||
          this._gpuBlitCanvas.width !== dstW ||
          this._gpuBlitCanvas.height !== dstH
        ) {
          this._gpuBlitCanvas = new OffscreenCanvas(dstW, dstH);
          this._gpuBlitCtx = this._gpuBlitCanvas.getContext('2d', {
            alpha: false,
            desynchronized: true,
          });
        }
        if (this._gpuBlitCtx && typeof this._gpuBlitCanvas.transferToImageBitmap === 'function') {
          this._gpuBlitCtx.drawImage(
            frame,
            rect.x,
            rect.y,
            rect.width,
            rect.height,
            0,
            0,
            dstW,
            dstH
          );
          const bitmap = this._gpuBlitCanvas.transferToImageBitmap();
          activeCtx.frames.push({
            timestampUs: tsUs,
            durationUs: durUs,
            width: dstW,
            height: dstH,
            format: 'BITMAP',
            matrix,
            fullRange,
            bitmap,
          });
          try {
            frame.close();
          } finally {
            this.openVideoFrames -= 1;
            this.closedVideoFrames += 1;
            this._notifyFrameWaiters();
          }
          return;
        }
      } catch {
        // Auto-fallback to software NV12 if GPU blit fails
        this.useGpuBitmapCache = false;
        this._gpuPathFailed = true;
        this.decodePath = 'sw-nv12';
      }
    }

    const format = frame.format;
    if (!isSupportedYuvFormat(format)) {
      try {
        frame.close();
      } finally {
        this.openVideoFrames -= 1;
        this.closedVideoFrames += 1;
        this._notifyFrameWaiters();
      }
      this._emitFallback(FALLBACK_REASONS.UNSUPPORTED_PIXEL_FORMAT);
      return;
    }

    const isFullCoded =
      rect.x === 0 &&
      rect.y === 0 &&
      rect.width === frame.codedWidth &&
      rect.height === frame.codedHeight;
    const copyOpts = isFullCoded ? undefined : { rect };
    const packedLen = Math.ceil(dstW * dstH * 1.5);
    const canDirectCopy =
      (format === 'NV12' || format === 'I420') && rect.width === dstW && rect.height === dstH;

    let needed = 0;
    try {
      needed = copyOpts ? frame.allocationSize(copyOpts) : frame.allocationSize();
    } catch {
      try {
        frame.close();
      } catch {
        // ignore
      }
      this.openVideoFrames -= 1;
      this.closedVideoFrames += 1;
      this._notifyFrameWaiters();
      return;
    }

    if (canDirectCopy && needed === packedLen) {
      // Fast path: pipeline parallel GPU->CPU copyTo() straight into the pooled NV12/I420 buffer
      // (zero scratch buffer, zero second 3.1 MiB memcpy, zero sequential readback stall).
      const dstBuf = this.pool.acquire(packedLen);
      const dstView = new Uint8Array(dstBuf);
      const tCopyStart = performance.now();
      let copyPromise;
      try {
        copyPromise = copyOpts ? frame.copyTo(dstView, copyOpts) : frame.copyTo(dstView);
      } catch {
        this.pool.release(dstBuf);
        try {
          frame.close();
        } catch {
          // ignore double-close
        }
        this.openVideoFrames -= 1;
        this.closedVideoFrames += 1;
        this._notifyFrameWaiters();
        return;
      }
      const job = copyPromise
        .then((layouts) => {
          this.totalCopyMs += performance.now() - tCopyStart;
          this.copyCount += 1;
          if (activeCtx.gen !== this.generation || this.destroyed || this.fallbackEmitted) {
            this.pool.release(dstBuf);
            return;
          }
          if (this._isTightLayout(layouts, format, dstW, dstH)) {
            activeCtx.frames.push({
              timestampUs: tsUs,
              durationUs: durUs,
              width: dstW,
              height: dstH,
              format,
              matrix,
              fullRange,
              buffer: dstBuf,
            });
            return;
          }
          // Rare padded layout even when allocationSize === packedLen: repack cleanly via copy.
          const tmp = new Uint8Array(dstView);
          const outFormat = packFramePlanes(
            tmp,
            format,
            rect.width,
            rect.height,
            layouts,
            dstView,
            dstW,
            dstH
          );
          activeCtx.frames.push({
            timestampUs: tsUs,
            durationUs: durUs,
            width: dstW,
            height: dstH,
            format: outFormat,
            matrix,
            fullRange,
            buffer: dstBuf,
          });
        })
        .catch(() => {
          this.pool.release(dstBuf);
        })
        .finally(() => {
          try {
            frame.close();
          } catch {
            // ignore double-close
          }
          this.openVideoFrames -= 1;
          this.closedVideoFrames += 1;
          this._notifyFrameWaiters();
        });
      activeCtx.pendingCopies.add(job);
      job.finally(() => activeCtx.pendingCopies.delete(job));
      return;
    }

    // Fallback serialized path for 10-bit, downscaling (4K), or padded driver strides.
    const job = activeCtx.copyChain.then(async () => {
      const tCopyStart = performance.now();
      try {
        if (activeCtx.gen !== this.generation || this.destroyed || this.fallbackEmitted) {
          return;
        }
        if (!this.scratchBuffer || this.scratchBuffer.byteLength < needed) {
          this.scratchBuffer = new ArrayBuffer(needed);
        }
        const scratchView = new Uint8Array(this.scratchBuffer, 0, needed);
        const layouts = copyOpts
          ? await frame.copyTo(scratchView, copyOpts)
          : await frame.copyTo(scratchView);

        if (activeCtx.gen !== this.generation || this.destroyed || this.fallbackEmitted) {
          return;
        }

        await this._macroYield();
        if (activeCtx.gen !== this.generation || this.destroyed || this.fallbackEmitted) {
          return;
        }

        const dstBuf = this.pool.acquire(packedLen);
        const dstView = new Uint8Array(dstBuf);
        const outFormat = packFramePlanes(
          scratchView,
          format,
          rect.width,
          rect.height,
          layouts,
          dstView,
          dstW,
          dstH
        );
        this.totalCopyMs += performance.now() - tCopyStart;
        this.copyCount += 1;
        activeCtx.frames.push({
          timestampUs: tsUs,
          durationUs: durUs,
          width: dstW,
          height: dstH,
          format: outFormat,
          matrix,
          fullRange,
          buffer: dstBuf,
        });
      } catch {
        // Closed/errored frame or copy failure — handled by finally close
      } finally {
        try {
          frame.close();
        } catch {
          // ignore double-close
        }
        this.openVideoFrames -= 1;
        this.closedVideoFrames += 1;
        this._notifyFrameWaiters();
      }
    });

    activeCtx.copyChain = job;
  }

  async _decodeGop(gop, myGen, { maxTimestampUs = null } = {}) {
    const keyOnly = this._rate <= REVERSE_DEFAULTS.fastSeekThreshold;
    let feedChunks = keyOnly ? gop.chunks.filter((c) => c.type === 'key') : gop.chunks;
    if (Number.isFinite(maxTimestampUs) && !keyOnly) {
      const sliced = feedChunks.filter((c) => c.timestampUs <= maxTimestampUs);
      if (sliced.length > 0 && sliced[0].type === 'key') {
        feedChunks = sliced;
      }
    }
    if (feedChunks.length === 0) {
      return null;
    }

    const decoder = await this._ensureVideoDecoder(gop.initId, feedChunks.length);
    if (!decoder || myGen !== this.generation || this.destroyed) {
      return null;
    }

    const yieldBatchSize = this.sourceHeight >= 2000 ? 2 : this.sourceHeight > 1080 ? 4 : 8;

    this.store.pinSegments(gop.segSeqs);
    const ctx = {
      gen: myGen,
      targetW: this.targetDims.width,
      targetH: this.targetDims.height,
      frames: [],
      copyChain: Promise.resolve(),
      pendingCopies: new Set(),
    };
    this._activeDecodeContext = ctx;

    try {
      let fedInBatch = 0;
      for (const chunk of feedChunks) {
        if (myGen !== this.generation || this.destroyed || this.fallbackEmitted) {
          break;
        }
        while (
          (decoder.decodeQueueSize > REVERSE_DEFAULTS.maxDecodeQueueSize ||
            this.openVideoFrames >= 6) &&
          myGen === this.generation &&
          !this.destroyed &&
          !this.fallbackEmitted
        ) {
          await this._waitForDecoderSlot(decoder, myGen);
        }
        if (decoder.state !== 'configured') {
          break;
        }
        decoder.decode(
          new this.EncodedVideoChunkCtor({
            type: chunk.type,
            timestamp: chunk.timestampUs,
            duration: chunk.durationUs,
            data: chunk.data,
          })
        );
        fedInBatch += 1;
        if (fedInBatch >= yieldBatchSize) {
          fedInBatch = 0;
          await this._macroYield();
        }
      }

      if (decoder.state === 'configured' && myGen === this.generation && !this.destroyed) {
        await decoder.flush();
      }
      await ctx.copyChain;
      if (ctx.pendingCopies.size > 0) {
        await Promise.all([...ctx.pendingCopies]);
      }
    } catch {
      if (myGen === this.generation && !this.destroyed) {
        this._emitFallback(FALLBACK_REASONS.DECODER_ERROR);
      }
    } finally {
      if (this._activeDecodeContext === ctx) {
        this._activeDecodeContext = null;
      }
      this.store.unpinSegments(gop.segSeqs);
    }

    if (myGen !== this.generation || this.destroyed) {
      for (const f of ctx.frames) {
        if (f.bitmap) {
          f.bitmap.close?.();
        } else {
          this.pool.release(f.buffer);
        }
      }
      return null;
    }

    // Strict PTS ascending sort so backward drain handles B-frames accurately.
    ctx.frames.sort((a, b) => a.timestampUs - b.timestampUs);
    return {
      gopId: gop.gopId,
      initId: gop.initId,
      segSeqs: gop.segSeqs,
      frames: ctx.frames,
    };
  }

  handleTick(_mainNowMs) {
    if (
      !this.initialized ||
      this.paused ||
      this.hidden ||
      this.qualitySwitching ||
      this.destroyed ||
      this.fallbackEmitted ||
      !this.activeSlot
    ) {
      return;
    }
    this.tickCount += 1;
    // Always measure elapsed time in the Worker's own clock domain; MAIN-world
    // rAF timestamps have a different performance.timeOrigin than the Worker!
    const nowMs = performance.now();
    if (this.lastTickAt > 0) {
      const gap = nowMs - this.lastTickAt;
      if (gap > this.maxTickGapMs) {
        this.maxTickGapMs = gap;
      }
    }
    this.lastTickAt = nowMs;

    // Estimate target media time from audio clock anchor (if fresh & running) else wall clock
    let targetPtsSec;
    if (
      this._audioActive() &&
      this.audioAnchor &&
      !this.audioAnchor.starved &&
      this.audioAnchor.effectiveRate !== 0 &&
      nowMs - this.lastAudioAnchorAt < REVERSE_DEFAULTS.audioClockStaleMs
    ) {
      const elapsedSec = Math.max(0, (nowMs - this.lastAudioAnchorAt) / 1000);
      targetPtsSec =
        this.audioAnchor.mediaTimeSec - elapsedSec * Math.abs(this.audioAnchor.effectiveRate);
    } else {
      targetPtsSec = this.basePtsSec - ((nowMs - this.baseWallMs) / 1000) * Math.abs(this._rate);
    }

    if (targetPtsSec <= 0) {
      this.playheadSec = 0;
      this.paused = true;
      this._setAudioWorkletRate(0);
      this.postMain({ type: 'reach-start', ptsSec: 0 });
      this._emitTelemetry(nowMs, true);
      return;
    }

    if (!this.activeSlot || this.activeSlot.frames.length === 0) {
      this.stalls += 1;
      this.basePtsSec = this.playheadSec;
      this.baseWallMs = nowMs;
      this._emitTelemetry(nowMs, false);
      return;
    }

    const targetPtsUs = targetPtsSec * 1e6;
    let advanced = false;

    while (
      this.activeFrameIdx > 0 &&
      this.activeSlot.frames[this.activeFrameIdx - 1].timestampUs >= targetPtsUs
    ) {
      this.activeFrameIdx -= 1;
      if (advanced) {
        this.drops += 1;
      }
      advanced = true;
    }

    // Swap ping-pong slot when active GOP drains past index 0
    if (this.activeFrameIdx === 0 && targetPtsUs < this.activeSlot.frames[0].timestampUs - 5000) {
      const curIdx = this._findActiveGopIndex();
      const curGop = curIdx >= 0 ? this.gops[curIdx] : null;
      const prevGop = curIdx > 0 ? this.gops[curIdx - 1] : null;
      const hasGap = Boolean(prevGop && curGop && this._hasGapBetweenGops(prevGop, curGop));

      if (!hasGap && this.standbySlot && this.standbySlot.frames.length > 0) {
        const old = this.activeSlot;
        this.activeSlot = this.standbySlot;
        this.standbySlot = null;
        this._releaseSlot(old);
        this.activeFrameIdx = this.activeSlot.frames.length - 1;
        advanced = true;

        // Kick off prefetch for GOP N-2 (only if contiguous)
        const nextIdx = this._findActiveGopIndex();
        if (nextIdx > 0 && !this._hasGapBetweenGops(this.gops[nextIdx - 1], this.gops[nextIdx])) {
          this._prefetchPreviousGop(nextIdx - 1, this.generation);
        }
        this._maybeRequestHistory();
      } else {
        const cov = this.sourceId
          ? this.store.getCoverage(this.sourceId, 'video')
          : { earliest: Infinity };
        if (
          !hasGap &&
          curIdx <= 0 &&
          this.demuxPendingCount === 0 &&
          !this.standbyDecoding &&
          (cov.earliest <= 0.15 || this.historyExhausted)
        ) {
          const stopPts = cov.earliest <= 0.15 ? 0 : Math.max(0, cov.earliest);
          this.playheadSec = stopPts;
          this.paused = true;
          this._setBuffering(false);
          this._setAudioWorkletRate(0);
          this.postMain({ type: 'reach-start', ptsSec: stopPts });
          this._emitTelemetry(nowMs, true);
          return;
        }
        this.stalls += 1;
        this._setBuffering(true);
        this.basePtsSec = this.playheadSec;
        this.baseWallMs = nowMs;
        if (!hasGap && curIdx > 0 && !this.standbyDecoding) {
          this._prefetchPreviousGop(curIdx - 1, this.generation);
        }
        this._maybeRequestHistory();
        this._emitTelemetry(nowMs, false);
        return;
      }
    }

    if (advanced) {
      if (this.buffering) {
        this._setBuffering(false);
      }
      const frame = this.activeSlot.frames[this.activeFrameIdx];
      this.playheadSec = frame.timestampUs / 1e6;
      this._presentFrame(frame);
      this._recordPresentation(nowMs);
    }

    if (this._audioActive() && !this.audioDecoding) {
      this._checkAudioWatchdog(nowMs);
      this._pumpAudioBatch().catch(() => {});
    }

    this._emitTelemetry(nowMs, false);
  }

  _checkAudioWatchdog(nowMs) {
    if (!this.useMainAudio || !this._audioActive() || this.audioDecoding) {
      this._audioStarvedSinceMs = 0;
      return;
    }
    const minQueued = REVERSE_DEFAULTS.audioWatchdogMinQueuedSec;
    if (this.audioQueuedSec < minQueued) {
      if (this._audioStarvedSinceMs === 0) {
        this._audioStarvedSinceMs = nowMs;
      } else if (nowMs - this._audioStarvedSinceMs >= REVERSE_DEFAULTS.audioWatchdogStallMs) {
        this._audioStarvedSinceMs = nowMs;
        // Re-anchor audio right at current playhead and recreate decoder if closed/errored
        this.audioNextTargetUs = Math.max(0, (this.playheadSec + 0.05) * 1e6);
        if (this.audioDecoder && this.audioDecoder.state === 'closed') {
          this.audioDecoder = null;
          this.activeAudioInitId = null;
        }
        this._audioFirstBlockAfterFlush = true;
      }
    } else {
      this._audioStarvedSinceMs = 0;
    }
  }

  _presentFrame(frame) {
    if (!this.renderer || !frame) {
      return;
    }
    const t0 = performance.now();
    if (frame.bitmap && this.useBitmapTransfer && typeof OffscreenCanvas !== 'undefined') {
      try {
        if (
          !this._gpuPresentCanvas ||
          this._gpuPresentCanvas.width !== frame.width ||
          this._gpuPresentCanvas.height !== frame.height
        ) {
          this._gpuPresentCanvas = new OffscreenCanvas(frame.width, frame.height);
          this._gpuPresentCtx = this._gpuPresentCanvas.getContext('2d', {
            alpha: false,
            desynchronized: true,
          });
        }
        if (this._gpuPresentCtx) {
          this._gpuPresentCtx.drawImage(frame.bitmap, 0, 0);
          const bitmap = this._gpuPresentCanvas.transferToImageBitmap();
          this.postMain(
            {
              type: 'frame',
              bitmap,
              ptsSec: frame.timestampUs / 1e6,
              seekEpoch: this.seekEpoch,
              width: frame.width,
              height: frame.height,
            },
            [bitmap]
          );
          this.totalRenderMs += performance.now() - t0;
          this.renderCount += 1;
          return;
        }
      } catch {
        // Fall through to renderer if available
      }
    }
    this.renderer.renderFrame(frame, this.videoFit);
    if (
      this.useBitmapTransfer &&
      this.internalCanvas &&
      typeof this.internalCanvas.transferToImageBitmap === 'function'
    ) {
      const bitmap = this.internalCanvas.transferToImageBitmap();
      this.postMain(
        {
          type: 'frame',
          bitmap,
          ptsSec: frame.timestampUs / 1e6,
          seekEpoch: this.seekEpoch,
          width: frame.width,
          height: frame.height,
        },
        [bitmap]
      );
    }
    this.totalRenderMs += performance.now() - t0;
    this.renderCount += 1;
  }

  _recordPresentation(nowMs = performance.now()) {
    this.presentedCount += 1;
    this.fpsWindowFrames += 1;
    this.lastPresentedAt = nowMs;
    const elapsed = nowMs - this.fpsWindowStart;
    if (elapsed >= 500) {
      this.measuredFps = (this.fpsWindowFrames * 1000) / elapsed;
      this.fpsWindowStart = nowMs;
      this.fpsWindowFrames = 0;
    }
  }

  _maybeRequestHistory() {
    if (!this.sourceId) {
      return;
    }
    const segs = this.store
      .getSegmentsForTrack(this.sourceId, 'video')
      .filter((s) => Number.isFinite(s.startSec) && Number.isFinite(s.endSec))
      .sort((a, b) => a.startSec - b.startSec);
    if (segs.length === 0) {
      return;
    }

    // Merge contiguous ranges (0.25s tolerance) to detect both leading and interior holes.
    const merged = [];
    for (const s of segs) {
      if (merged.length === 0 || s.startSec - merged[merged.length - 1].end > 0.25) {
        merged.push({ start: s.startSec, end: s.endSec });
      } else if (s.endSec > merged[merged.length - 1].end) {
        merged[merged.length - 1].end = s.endSec;
      }
    }

    // Find the merged range containing (or immediately preceding) playheadSec.
    let activeRange = merged[0];
    for (let i = merged.length - 1; i >= 0; i--) {
      if (merged[i].start <= this.playheadSec + 0.5) {
        activeRange = merged[i];
        break;
      }
    }

    if (activeRange.start <= 0.1) {
      return;
    }
    let avgGopSec = 2.0;
    if (this.gops.length > 0) {
      let total = 0;
      for (const g of this.gops) {
        total += Math.max(0.5, (g.endPtsUs - g.startPtsUs) / 1e6);
      }
      avgGopSec = total / this.gops.length;
    }
    const isHighRes = this.sourceHeight > 1080;
    const leadSec = isHighRes
      ? Math.max(REVERSE_DEFAULTS.prefetchLead4KSec, 3 * avgGopSec)
      : Math.max(REVERSE_DEFAULTS.prefetchLeadSec, 2 * avgGopSec);

    if (this.playheadSec - activeRange.start <= leadSec) {
      const targetTimeSec = Math.max(0, activeRange.start - REVERSE_DEFAULTS.nudgeStepSec);
      this.postMain({
        type: 'need-earlier-history',
        targetTimeSec,
        earliestBufferedSec: activeRange.start,
      });
    }
  }

  _applyFadeRamp(channels, sampleRate, fadeStart, fadeEnd) {
    const fadeLen = Math.max(
      1,
      Math.round((sampleRate * (REVERSE_DEFAULTS.audioFadeSamplesMs || 3)) / 1000)
    );
    for (let ch = 0; ch < channels.length; ch++) {
      const buf = channels[ch];
      if (buf.length < 64) {
        continue;
      }
      const n = Math.min(fadeLen, Math.floor(buf.length / 2));
      if (n <= 0) {
        continue;
      }
      if (fadeStart) {
        for (let i = 0; i < n; i++) {
          const w = 0.5 * (1 - Math.cos((Math.PI * i) / n));
          buf[i] *= w;
        }
      }
      if (fadeEnd) {
        for (let i = 0; i < n; i++) {
          const w = 0.5 * (1 - Math.cos((Math.PI * i) / n));
          buf[buf.length - 1 - i] *= w;
        }
      }
    }
  }

  async _pumpAudioBatch() {
    if (
      !this._audioActive() ||
      !this.sourceId ||
      this.audioDecoding ||
      typeof this.AudioDecoderCtor !== 'function'
    ) {
      return;
    }
    const scaledAheadSec = Math.max(
      REVERSE_DEFAULTS.audioBlockAheadSec,
      0.9 * Math.abs(this._rate)
    );
    // Re-anchor audio immediately if starved or drifted out of the active playhead window
    // (eliminates 10-second audio dropouts after seeks/buffering stalls).
    const maxAheadUs = (this.playheadSec + 0.75) * 1e6;
    const minAheadUs = (this.playheadSec - scaledAheadSec - 0.5) * 1e6;
    if (
      this.useMainAudio &&
      (this.audioNextTargetUs > maxAheadUs ||
        (this.audioQueuedSec < REVERSE_DEFAULTS.audioWatchdogMinQueuedSec &&
          this.audioNextTargetUs < minAheadUs))
    ) {
      this.audioNextTargetUs = Math.max(0, (this.playheadSec + 0.05) * 1e6);
    } else if (
      this.useMainAudio &&
      this.audioNextTargetUs < (this.playheadSec - scaledAheadSec) * 1e6
    ) {
      return;
    }
    const separateAudioSegs = this.store.getSegmentsForTrack(this.sourceId, 'audio');
    const audioSegs =
      separateAudioSegs.length > 0
        ? separateAudioSegs
        : this.store.getSegmentsForTrack(this.sourceId, 'video');
    const allChunks = [];
    for (const seg of audioSegs) {
      const list = this.audioChunksBySeg.get(seg.segSeq);
      if (list) {
        for (let i = 0; i < list.length; i++) {
          allChunks.push(list[i]);
        }
      }
    }
    if (allChunks.length === 0) {
      return;
    }
    // Sort ascending by timestampUs and deduplicate overlapping re-fetches.
    allChunks.sort((a, b) => a.timestampUs - b.timestampUs);
    const deduped = [];
    for (let i = 0; i < allChunks.length; i++) {
      if (
        deduped.length === 0 ||
        allChunks[i].timestampUs !== deduped[deduped.length - 1].timestampUs
      ) {
        deduped.push(allChunks[i]);
      }
    }

    // Find batch ending at or before audioNextTargetUs
    let endIdx = -1;
    for (let i = deduped.length - 1; i >= 0; i--) {
      if (deduped[i].timestampUs < this.audioNextTargetUs) {
        endIdx = i;
        break;
      }
    }
    if (endIdx < 0) {
      return;
    }

    // Gap guard: allow audio within [playheadSec - 4s, playheadSec + 0.5s] so independent
    // YouTube audio/video segment boundaries never starve audio for a full cycle.
    const endChunk = deduped[endIdx];
    const endChunkEndUs = endChunk.timestampUs + (endChunk.durationUs || 0);
    if (endChunkEndUs < (this.playheadSec - 4.0) * 1e6) {
      return;
    }

    const batchInitId = endChunk.initId;
    const initEntry = this.demuxer.initCache.get(batchInitId);
    const cfg = initEntry?.audioConfig;
    if (!cfg) {
      return;
    }
    const isOpus = /opus/i.test(cfg.codec || '');
    const isStartup = this._audioFirstBlockAfterFlush;
    const batchSize = isStartup
      ? REVERSE_DEFAULTS.reverseAudioBatchFrames
      : isOpus
        ? REVERSE_DEFAULTS.audioBatchFramesOpus
        : REVERSE_DEFAULTS.audioBatchFramesAac;
    const prerollCount = isOpus
      ? REVERSE_DEFAULTS.audioPrerollFramesOpus
      : REVERSE_DEFAULTS.audioPrerollFramesAac;

    let batchStart = Math.max(0, endIdx - batchSize + 1);
    while (batchStart < endIdx && deduped[batchStart].initId !== batchInitId) {
      batchStart += 1;
    }
    let prerollStart = Math.max(0, batchStart - prerollCount);
    while (prerollStart < batchStart && deduped[prerollStart].initId !== batchInitId) {
      prerollStart += 1;
    }

    this.audioTrackCaptured = true;
    this.audioCodec = cfg.codec || this.audioCodec;

    // Acquire lock BEFORE any await so concurrent ticks can never run two batches at once.
    this.audioDecoding = true;
    const myEpoch = this.audioEpoch;
    this._activeAudioBatchEpoch = myEpoch;
    try {
      if (
        !this.audioInitSupported.has(batchInitId) &&
        typeof this.AudioDecoderCtor.isConfigSupported === 'function'
      ) {
        try {
          const sup = await this.AudioDecoderCtor.isConfigSupported(cfg);
          if (this.destroyed || myEpoch !== this.audioEpoch) {
            return;
          }
          this.audioInitSupported.set(batchInitId, Boolean(sup?.supported));
          if (!sup?.supported) {
            this.audioError = `unsupported-audio-codec:${cfg.codec}`;
            return;
          }
        } catch {
          this.audioInitSupported.set(batchInitId, false);
          this.audioError = `audio-config-check-failed:${cfg.codec}`;
          return;
        }
      } else if (this.audioInitSupported.get(batchInitId) === false) {
        return;
      }

      if (
        !this.audioDecoder ||
        this.audioDecoder.state === 'closed' ||
        this.activeAudioInitId !== batchInitId
      ) {
        if (this.audioDecoder && this.audioDecoder.state !== 'closed') {
          try {
            this.audioDecoder.close();
          } catch {
            // ignore
          }
        }
        this.activeAudioInitId = batchInitId;
        this.audioDecoderSyntheticTs = 0;
        this.audioMetaQueue = [];

        const dec = new this.AudioDecoderCtor({
          output: (audioData) => {
            if (this.audioDecoder !== dec) {
              audioData.close();
              return;
            }
            this._onAudioDecoded(audioData, this._activeAudioBatchEpoch);
          },
          error: (err) => {
            if (this.audioDecoder === dec) {
              this.audioError = String(err?.message || err || 'audio-decoder-error');
              this.audioDecoder = null;
            }
          },
        });
        dec.configure(cfg);
        this.audioDecoder = dec;
      }

      const feedSlice = deduped.slice(prerollStart, endIdx + 1);
      const batchDecoded = [];
      this._currentAudioBatch = batchDecoded;

      for (let i = 0; i < feedSlice.length; i++) {
        const c = feedSlice[i];
        const isPreroll = prerollStart + i < batchStart;
        const synthTs = this.audioDecoderSyntheticTs;
        this.audioDecoderSyntheticTs += Math.max(1, c.durationUs);
        this.audioMetaQueue.push({
          synthTs,
          origTsUs: c.timestampUs,
          origDurUs: c.durationUs,
          isPreroll,
        });
        this.audioDecoder.decode(
          new this.EncodedAudioChunkCtor({
            type: 'key',
            timestamp: synthTs,
            duration: c.durationUs,
            data: c.data,
          })
        );
      }
      await this.audioDecoder.flush();

      if (!this.destroyed && myEpoch === this.audioEpoch && batchDecoded.length > 0) {
        if (this.audioPort) {
          // Legacy AudioWorklet port path
          for (let i = batchDecoded.length - 1; i >= 0; i--) {
            const item = batchDecoded[i];
            this.audioPort.postMessage(
              {
                type: 'push',
                epoch: this.audioEpoch,
                sequence: this.audioSeq++,
                headMediaTimeUs: item.origTsUs + item.origDurUs,
                direction: -1,
                sampleRate: item.sampleRate,
                numberOfChannels: item.numberOfChannels,
                numberOfFrames: item.numberOfFrames,
                samples: item.samples,
              },
              [item.samples.buffer]
            );
          }
        } else {
          // Top-level AudioContext path: stitch reversed frames [newest..oldest]
          // matching the first frame's sampleRate/channelCount cleanly.
          const first = batchDecoded[batchDecoded.length - 1];
          const sampleRate = first.sampleRate;
          const numberOfChannels = first.numberOfChannels;
          let compatibleStart = 0;
          for (let i = batchDecoded.length - 1; i >= 0; i--) {
            if (
              batchDecoded[i].sampleRate !== sampleRate ||
              batchDecoded[i].numberOfChannels !== numberOfChannels
            ) {
              compatibleStart = i + 1;
              break;
            }
          }
          const compatible = batchDecoded.slice(compatibleStart);
          const last = compatible[0];
          let totalFrames = 0;
          for (let i = 0; i < compatible.length; i++) {
            totalFrames += compatible[i].numberOfFrames;
          }
          const channels = [];
          const transfers = [];
          for (let ch = 0; ch < numberOfChannels; ch++) {
            const out = new Float32Array(totalFrames);
            let offset = 0;
            for (let i = compatible.length - 1; i >= 0; i--) {
              const item = compatible[i];
              const srcPlane = item.samples.subarray(
                ch * item.numberOfFrames,
                (ch + 1) * item.numberOfFrames
              );
              out.set(srcPlane, offset);
              offset += item.numberOfFrames;
            }
            channels.push(out);
            transfers.push(out.buffer);
          }
          const isTrackStart = batchStart === 0 && compatibleStart === 0;
          const activeGopKey = this.activeSlot?.gopId || null;
          const gopChanged =
            activeGopKey !== null &&
            this._lastAudioGopKey !== null &&
            activeGopKey !== this._lastAudioGopKey;
          const fadeStart = this._audioFirstBlockAfterFlush || gopChanged || compatibleStart > 0;
          const fadeEnd = isTrackStart || gopChanged || compatibleStart > 0;
          if (fadeStart || fadeEnd) {
            this._applyFadeRamp(channels, sampleRate, fadeStart, fadeEnd);
          }
          this._audioFirstBlockAfterFlush = false;
          this._lastAudioGopKey = activeGopKey;
          this.decodedAudioBlocks += 1;
          this.postMain(
            {
              type: 'audio-block',
              epoch: this.audioEpoch,
              seekEpoch: this.seekEpoch,
              seq: this.audioSeq++,
              startMediaTimeUs: last.origTsUs,
              endMediaTimeUs: first.origTsUs + first.origDurUs,
              durationSec: totalFrames / sampleRate,
              sampleRate,
              numberOfChannels,
              numberOfFrames: totalFrames,
              channels,
            },
            transfers
          );
          if (compatibleStart > 0) {
            this.audioNextTargetUs = compatible[0].origTsUs;
            return;
          }
        }
        this.audioNextTargetUs = deduped[batchStart].timestampUs;
      }
    } catch (err) {
      this.audioError = String(err?.message || err || 'audio-pump-failed');
    } finally {
      this.audioMetaQueue.length = 0;
      this._currentAudioBatch = null;
      this.audioDecoding = false;
    }
  }

  _onAudioDecoded(audioData, myEpoch) {
    this.openAudioData += 1;
    try {
      if (myEpoch !== this.audioEpoch || !this._currentAudioBatch) {
        return;
      }
      const meta = this.audioMetaQueue.shift();
      if (!meta || meta.isPreroll) {
        // Explicitly discard preroll output so audio never duplicates!
        return;
      }
      const { numberOfChannels, numberOfFrames, sampleRate } = audioData;
      const samples = new Float32Array(numberOfChannels * numberOfFrames);
      try {
        for (let ch = 0; ch < numberOfChannels; ch++) {
          const plane = samples.subarray(ch * numberOfFrames, (ch + 1) * numberOfFrames);
          audioData.copyTo(plane, { format: 'f32-planar', planeIndex: ch });
          plane.reverse();
        }
      } catch {
        // Fallback for decoders that reject plane conversion to f32-planar
        const interleaved = new Float32Array(numberOfChannels * numberOfFrames);
        audioData.copyTo(interleaved, { format: 'f32' });
        for (let ch = 0; ch < numberOfChannels; ch++) {
          const plane = samples.subarray(ch * numberOfFrames, (ch + 1) * numberOfFrames);
          for (let i = 0; i < numberOfFrames; i++) {
            plane[i] = interleaved[i * numberOfChannels + ch];
          }
          plane.reverse();
        }
      }
      this._currentAudioBatch.push({
        origTsUs: meta.origTsUs,
        origDurUs: meta.origDurUs,
        sampleRate,
        numberOfChannels,
        numberOfFrames,
        samples,
      });
    } finally {
      audioData.close();
      this.openAudioData = Math.max(0, this.openAudioData - 1);
    }
  }

  handleSetSpeed(speed) {
    const prevRate = this._rate;
    const prevKeyOnly = prevRate <= REVERSE_DEFAULTS.fastSeekThreshold;
    this._rate = speed;
    this.basePtsSec = this.playheadSec;
    this.baseWallMs = performance.now();
    this._setAudioWorkletRate(this._audioActive() ? this._rate : 0);
    if (!this._audioActive() || Math.abs(Math.abs(speed) - Math.abs(prevRate)) > 0.001) {
      this.audioNextTargetUs = this.playheadSec * 1e6;
      this._flushAudioWorklet(this.audioNextTargetUs);
      if (this.initialized && this._audioActive() && !this.audioDecoding) {
        this._pumpAudioBatch().catch(() => {});
      }
    }
    const nextKeyOnly = this._rate <= REVERSE_DEFAULTS.fastSeekThreshold;
    if (prevKeyOnly !== nextKeyOnly && this.initialized && !this.paused) {
      this._startFromPlayhead(this.playheadSec);
    }
  }

  handlePause() {
    this.paused = true;
    this._setAudioWorkletRate(0);
    this.audioNextTargetUs = this.playheadSec * 1e6;
    this._flushAudioWorklet(this.audioNextTargetUs);
  }

  handleResume() {
    if (this.playheadSec <= 0) {
      return;
    }
    this.paused = false;
    this.basePtsSec = this.playheadSec;
    this.baseWallMs = performance.now();
    this.audioNextTargetUs = this.playheadSec * 1e6;
    this._flushAudioWorklet(this.audioNextTargetUs);
    this._setAudioWorkletRate(this._audioActive() ? this._rate : 0);
    if (this.initialized && this._audioActive() && !this.audioDecoding) {
      this._pumpAudioBatch().catch(() => {});
    }
  }

  handleSeek(timeSec, seekEpoch = null) {
    if (Number.isFinite(seekEpoch)) {
      this.seekEpoch = seekEpoch;
    }
    const targetSec = Math.max(0, timeSec);
    this.playheadSec = targetSec;
    this.basePtsSec = targetSec;
    this.baseWallMs = performance.now();
    this.audioNextTargetUs = targetSec * 1e6;
    this.historyExhausted = false;
    this._pendingSeekTargetSec = null;
    this._flushAudioWorklet(this.audioNextTargetUs);
    if (!this.initialized) {
      return;
    }
    if (targetSec <= 0) {
      this.paused = true;
      this._setBuffering(false);
      this.postMain({ type: 'reach-start', ptsSec: 0 });
      return;
    }
    if (this.gops.length === 0) {
      return;
    }
    if (this._isTimeCoveredByVideo(targetSec)) {
      this._startFromPlayhead(targetSec);
      return;
    }
    // Outside cached SegmentStore: hold buffering, flush old slots, and issue ONE prefetch nudge.
    this.generation += 1;
    this._notifyFrameWaiters();
    this._releaseSlot(this.activeSlot);
    this._releaseSlot(this.standbySlot);
    this.activeSlot = null;
    this.standbySlot = null;
    this.activeFrameIdx = -1;
    this._pendingSeekTargetSec = targetSec;
    this._setBuffering(true);
    this.postMain({
      type: 'need-earlier-history',
      targetTimeSec: Math.max(0, targetSec - 2.0),
      earliestBufferedSec: targetSec,
    });
  }

  handleResize({ viewportW, viewportH, dpr, videoFit }) {
    this.viewportW = viewportW || this.viewportW;
    this.viewportH = viewportH || this.viewportH;
    this.dpr = dpr || this.dpr;
    this.videoFit = videoFit || this.videoFit;
    if (!this.useBitmapTransfer) {
      this.renderer?.resize(this.viewportW, this.viewportH, this.dpr);
    }
    // Re-evaluate target dimensions on Theater / Fullscreen resize (never stay stuck at small res)
    if (this.initialized && this.activeDecoderInitId && this.qualityMode === 'saver') {
      const initEntry = this.demuxer.initCache.get(this.activeDecoderInitId);
      const cfg = initEntry?.videoConfig;
      if (cfg) {
        const softCapBytes = this.memoryBudgetMB * 1024 * 1024;
        const hardCapBytes = Math.min(
          REVERSE_DEFAULTS.maxMemoryMB * 1024 * 1024,
          Math.round(softCapBytes * 2)
        );
        const curGopFrames = this.activeSlot?.frames?.length || 60;
        const nextDims = computeTargetDimensions(
          cfg.codedWidth || this.viewportW,
          cfg.codedHeight || this.viewportH,
          curGopFrames,
          this.viewportW,
          this.viewportH,
          this.dpr,
          softCapBytes,
          hardCapBytes,
          this.qualityMode
        );
        if (
          nextDims.ok &&
          this.targetDims &&
          (nextDims.width > this.targetDims.width || nextDims.height > this.targetDims.height)
        ) {
          this.targetDims = nextDims;
          this._startFromPlayhead(this.playheadSec);
          return;
        }
      }
    }
    if (
      this.activeSlot &&
      this.activeFrameIdx >= 0 &&
      this.activeSlot.frames[this.activeFrameIdx]
    ) {
      this._presentFrame(this.activeSlot.frames[this.activeFrameIdx]);
    }
  }

  handleTabHidden(hidden) {
    this.hidden = Boolean(hidden);
    if (this.hidden) {
      this._setAudioWorkletRate(0);
      this.audioNextTargetUs = this.playheadSec * 1e6;
      this._flushAudioWorklet(this.audioNextTargetUs);
      if (this.hiddenCloseTimer !== null) {
        clearTimeout(this.hiddenCloseTimer);
      }
      // Release system-wide Chromium hardware VideoDecoder session after 5s grace
      this.hiddenCloseTimer = setTimeout(() => {
        this.hiddenCloseTimer = null;
        if (this.hidden && this.videoDecoder && this.videoDecoder.state !== 'closed') {
          this.generation += 1;
          this._notifyFrameWaiters();
          try {
            this.videoDecoder.close();
          } catch {
            // ignore
          }
          this.videoDecoder = null;
          this.activeDecoderInitId = null;
        }
      }, REVERSE_DEFAULTS.hiddenDecoderCloseMs);
    } else {
      if (this.hiddenCloseTimer !== null) {
        clearTimeout(this.hiddenCloseTimer);
        this.hiddenCloseTimer = null;
      }
      this.basePtsSec = this.playheadSec;
      this.baseWallMs = performance.now();
      this._setAudioWorkletRate(this._audioActive() ? this._rate : 0);
      if (this.initialized && !this.paused && !this.activeSlot && this.gops.length > 0) {
        this._startFromPlayhead(this.playheadSec);
      }
    }
  }

  _releaseSlot(slot) {
    if (!slot) {
      return;
    }
    for (const f of slot.frames) {
      if (f.bitmap) {
        f.bitmap.close?.();
      } else {
        this.pool.release(f.buffer);
      }
    }
    slot.frames.length = 0;
  }

  _emitFallback(reason) {
    if (this.fallbackEmitted || this.destroyed) {
      return;
    }
    this.fallbackEmitted = true;
    this._notifyFrameWaiters();
    this.postMain({ type: 'fallback', reason, ptsSec: this.playheadSec });
  }

  getStats() {
    const cov = this.sourceId
      ? this.store.getCoverage(this.sourceId, 'video')
      : { earliest: Infinity, latest: -Infinity };
    const st = this.store.getStats();
    return {
      activeTier: this.fallbackEmitted ? 2 : 1,
      fps: Number(this.measuredFps.toFixed(1)),
      presentedCount: this.presentedCount,
      tickCount: this.tickCount,
      avgCopyMs: this.copyCount > 0 ? Number((this.totalCopyMs / this.copyCount).toFixed(2)) : 0,
      avgRenderMs:
        this.renderCount > 0 ? Number((this.totalRenderMs / this.renderCount).toFixed(2)) : 0,
      maxTickGapMs: Number(this.maxTickGapMs.toFixed(1)),
      ptsSec: this.playheadSec,
      bufferEarliest: cov.earliest,
      bufferLatest: cov.latest,
      compressedBytes: st.compressedBytes,
      nv12Bytes: this.pool.getAllocatedBytes(),
      scaleFactor: this.targetDims?.scale ?? 1,
      sourceWidth: this.sourceWidth || this.targetDims?.width || 0,
      sourceHeight: this.sourceHeight || this.targetDims?.height || 0,
      decodedWidth: this.targetDims?.width || 0,
      decodedHeight: this.targetDims?.height || 0,
      colorMatrix: this.currentMatrix,
      decodePath: this.decodePath,
      openVideoFrames: this.openVideoFrames,
      openAudioData: this.openAudioData,
      closedVideoFrames: this.closedVideoFrames,
      leakedVideoFrames: this.openVideoFrames,
      drops: this.drops,
      stalls: this.stalls,
      buffering: this.buffering,
      qualitySwitching: this.qualitySwitching,
      codec: this.currentCodec,
      videoCodec: this.currentCodec,
      audioTrackCaptured: this.audioTrackCaptured,
      audioCodec: this.audioCodec,
      audioError: this.audioError,
      decodedAudioBlocks: this.decodedAudioBlocks,
      gopCount: this.gops.length,
    };
  }

  _emitTelemetry(nowMs, force) {
    if (!force && nowMs - this.lastTelemetryAt < 250) {
      return;
    }
    this.lastTelemetryAt = nowMs;
    this.postMain({ type: 'telemetry', stats: this.getStats() });
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.generation += 1;
    this._notifyFrameWaiters();

    if (this.hiddenCloseTimer !== null) {
      clearTimeout(this.hiddenCloseTimer);
      this.hiddenCloseTimer = null;
    }

    if (this.videoDecoder && this.videoDecoder.state !== 'closed') {
      try {
        this.videoDecoder.close();
      } catch {
        // ignore
      }
    }
    this.videoDecoder = null;

    if (this.audioDecoder && this.audioDecoder.state !== 'closed') {
      try {
        this.audioDecoder.close();
      } catch {
        // ignore
      }
    }
    this.audioDecoder = null;

    this._releaseSlot(this.activeSlot);
    this._releaseSlot(this.standbySlot);
    this.activeSlot = null;
    this.standbySlot = null;
    this.pool.clear();
    this.scratchBuffer = null;

    this.videoChunksBySeg.clear();
    this.audioChunksBySeg.clear();
    this.audioInitSupported.clear();
    this.gops = [];
    this.store.clear();
    this.demuxer.disposeAll();

    this.renderer?.destroy();
    this.renderer = null;
    this.internalCanvas = null;
    this._gpuBlitCanvas = null;
    this._gpuBlitCtx = null;
    this._gpuPresentCanvas = null;
    this._gpuPresentCtx = null;

    if (this._yieldChannel) {
      try {
        this._yieldChannel.port1.close();
        this._yieldChannel.port2.close();
      } catch {
        // ignore
      }
      this._yieldChannel = null;
    }
    this._yieldWaiters = [];

    if (this.audioPort) {
      try {
        this.audioPort.postMessage({ type: 'close' });
        this.audioPort.close();
      } catch {
        // ignore
      }
      this.audioPort = null;
    }
  }
}

// Worker runtime bootstrap (skipped cleanly when imported in Node/Vitest)
if (
  typeof self !== 'undefined' &&
  typeof WorkerGlobalScope !== 'undefined' &&
  self instanceof WorkerGlobalScope
) {
  let engine = null;
  let mainPort = null;
  let controlPort = null;

  const forwardFatalError = (detail) => {
    try {
      mainPort?.postMessage({
        type: 'fallback',
        reason: FALLBACK_REASONS.DECODER_ERROR,
        detail: String(detail || 'worker-error'),
      });
    } catch {
      // ignore closed port
    }
  };
  self.addEventListener?.('error', (event) => {
    forwardFatalError(event?.message || event?.error?.message || 'worker-uncaught-error');
  });
  self.addEventListener?.('unhandledrejection', (event) => {
    forwardFatalError(event?.reason?.message || event?.reason || 'worker-unhandled-rejection');
  });

  self.onmessage = (event) => {
    const msg = event.data;
    if (!msg || msg.type !== 'bootstrap') {
      return;
    }
    mainPort = msg.mainPort;
    controlPort = msg.controlPort;
    engine = new ReverseWorkerEngine({
      postMain: (m, transfer) => mainPort?.postMessage(m, transfer || []),
      postControl: (m, transfer) => controlPort?.postMessage(m, transfer || []),
    });
    engine.configureBootstrap({
      memoryBudgetMB: msg.memoryBudgetMB,
      audioEnabled: msg.audioEnabled,
      audioPort: msg.audioPort,
      qualityMode: msg.qualityMode,
    });

    controlPort.onmessage = (e) => {
      const d = e.data;
      if (!d) {
        return;
      }
      if (d.type === 'audio-port' && d.audioPort) {
        engine.attachAudioPort(d.audioPort);
      } else if (d.type === 'audio-state') {
        engine.setAudioState(d.state);
      }
    };

    mainPort.onmessage = (e) => {
      const d = e.data;
      if (!d || !engine) {
        return;
      }
      switch (d.type) {
        case 'ping':
          mainPort.postMessage({
            type: 'pong',
            pingId: d.pingId,
            nowMs: performance.now(),
            ptsSec: engine.playheadSec,
            openVideoFrames: engine.openVideoFrames,
            openAudioData: engine.openAudioData,
            buffering: engine.buffering,
            qualitySwitching: engine.qualitySwitching,
            gopCount: engine.gops.length,
          });
          break;
        case 'register-track':
          engine.handleRegisterTrack(d);
          break;
        case 'append':
          engine.handleAppend(d);
          break;
        case 'change-type':
          engine.handleChangeType(d);
          break;
        case 'sb-abort':
          engine.handleSbAbort(d);
          break;
        case 'sb-remove':
          engine.handleSbRemove(d);
          break;
        case 'track-removed':
          engine.handleTrackRemoved(d);
          break;
        case 'pause-for-switch':
          engine.handlePauseForSwitch();
          break;
        case 'resume-after-switch':
          engine.handleResumeAfterSwitch();
          break;
        case 'audio-anchor':
          engine.handleAudioAnchor(d);
          break;
        case 'history-exhausted':
          engine.handleHistoryExhausted();
          break;
        case 'set-audio-enabled':
          engine.handleSetAudioEnabled(d.enabled);
          break;
        case 'eos':
          engine.handleEos(d);
          break;
        case 'drm':
          engine.handleDrm(d);
          break;
        case 'init':
          Promise.resolve(engine.handleInit(d)).catch((err) => {
            engine?._emitFallback(FALLBACK_REASONS.DECODER_ERROR);
            mainPort?.postMessage({
              type: 'fallback',
              reason: FALLBACK_REASONS.DECODER_ERROR,
              detail: String(err?.stack || err),
            });
          });
          break;
        case 'tick':
          engine.handleTick(d.nowMs);
          break;
        case 'set-speed':
          engine.handleSetSpeed(d.speed);
          break;
        case 'pause':
          engine.handlePause();
          break;
        case 'resume':
          engine.handleResume();
          break;
        case 'seek':
          engine.handleSeek(d.timeSec, d.seekEpoch);
          break;
        case 'resize':
          engine.handleResize(d);
          break;
        case 'tab-hidden':
          engine.handleTabHidden(d.hidden);
          break;
        case 'get-stats':
          mainPort.postMessage({ type: 'telemetry', stats: engine.getStats(), reqId: d.reqId });
          break;
        case 'destroy':
          engine.destroy();
          mainPort?.close();
          controlPort?.close();
          engine = null;
          break;
      }
    };

    mainPort.start?.();
    controlPort.start?.();
  };
}
